<script lang="ts">
    import { onMount } from 'svelte'
    import ChevronLeft from '@lucide/svelte/icons/chevron-left'
    import ChevronRight from '@lucide/svelte/icons/chevron-right'
    import FolderOpen from '@lucide/svelte/icons/folder-open'
    import { afterNavigate, beforeNavigate } from '$app/navigation'
    import { page } from '$app/state'
    import Editor from '$lib/Editor.svelte'
    import { cachedDocuments, resetTransport, transport } from '$lib/transport'
    import { readCachedDocumentList } from '$lib/library-cache'
    import { getAuthToken, guardedPageScope, isKnownSignedOut, localPreferenceOwner, watchGuardedPageScope, type GuardedPageScope } from '$lib/auth'
    import { clerkPublishableKey, connection, watchRelayChange } from '$lib/settings'
    import type { DocumentInfo } from '@weft/sync-engine'

    const docId = $derived(page.params.doc!)
    const pageId = $derived(page.params.page!)

    // Mark when this page open began so open laps measure from the navigation,
    // not from tab open.
    $effect(() => {
        void docId
        void pageId
        ;(window as unknown as { __weftNavAt?: number }).__weftNavAt = performance.now()
    })

    const guarded = import.meta.env.PUBLIC_GUARDED_SAVES === '1'
    const clerkScopePilot = import.meta.env.PUBLIC_CLERK_SCOPED_NOTEBOOKS === '1'
    let scoped = $state<boolean | null>(clerkScopePilot && !guarded ? null : guarded)
    const notebookLifetime = new AbortController()
    let notebookScope = $state.raw<GuardedPageScope | null>(null)
    const notebookReady = $derived(scoped !== null && (!scoped || notebookScope !== null))
    const replica = $derived(notebookScope ? {
        account: notebookScope, guardedSaves: guarded, signal: notebookLifetime.signal,
    } : undefined)
    let notebookAccountChecked = $state(false)
    let notebookReloadRequired = $state(false)
    let notebookRelay: string | null = null
    let notebookProvider = ''
    let notebookOwner: string | null = null
    let ownerChanged = false
    let scopeChanged = $state(false)
    let reconnectRequired = $state(false)

    function selectedNotebookScope(): GuardedPageScope | null {
        const scope = guardedPageScope()
        return guarded || scope?.clerkAccount ? scope : null
    }

    function checkNotebookScope(): boolean {
        if (notebookReloadRequired) return true
        if (notebookRelay === null) return false
        const relayChanged = notebookRelay !== connection().cloudUrl
        const providerChanged = (scoped || clerkScopePilot) && notebookProvider !== clerkPublishableKey()
        const selected = scoped ? selectedNotebookScope() : null
        const owner = selected?.owner ?? localPreferenceOwner()
        if (notebookOwner !== null) {
            if (owner !== null) ownerChanged = owner !== notebookOwner
            else if (isKnownSignedOut()) ownerChanged = true
            // When an offline token expires, keep the previous verdict until
            // the active account is known again.
        }
        if (providerChanged || (scoped && (relayChanged || ownerChanged ||
            (notebookScope && selected?.key !== notebookScope.key)))) {
            // Fence changes even while the first token or editor bundle is in flight.
            notebookReloadRequired = true
            notebookLifetime.abort()
            resetTransport()
            return true
        }
        if (scoped) {
            // A cold or signed-out route can open when its first account is confirmed.
            notebookOwner ??= owner
            notebookScope ??= selected
        }
        const changed = relayChanged || ownerChanged
        if (changed && !scopeChanged) {
            resetTransport()
            reconnectRequired = true
        }
        scopeChanged = changed
        return changed
    }

    function opensAppPage(url: URL): boolean {
        return url.origin === window.location.origin && /^\/(app|library|settings)(\/|$)/.test(url.pathname)
    }

    // Keep the outgoing notebook mounted while its pending edits still
    // belong to the original relay. The Settings link opens a separate tab.
    beforeNavigate(({ cancel, to, type }) => {
        if (type !== 'leave' && to?.url && opensAppPage(to.url) && checkNotebookScope()) cancel()
    })

    afterNavigate(({ from, to }) => {
        if (to?.url && from?.url?.pathname !== to.url.pathname && !checkNotebookScope()) reconnectRequired = false
    })

    onMount(() => {
        notebookRelay = connection().cloudUrl
        notebookProvider = clerkPublishableKey()
        notebookOwner = localPreferenceOwner()
        scoped = guarded || (clerkScopePilot && notebookProvider.length > 0)
        checkNotebookScope()
        const listener = new AbortController()
        if (scoped || clerkScopePilot) watchGuardedPageScope(checkNotebookScope, listener.signal)
        else {
            watchRelayChange(checkNotebookScope, listener.signal)
            window.addEventListener('storage', checkNotebookScope, { signal: listener.signal })
        }
        // Also fence ordinary links that the browser may follow without a
        // SvelteKit navigation intent, such as a full same-origin load.
        window.addEventListener('click', (event) => {
            const link = event.target instanceof Element ? event.target.closest('a[href]') : null
            if (!(link instanceof HTMLAnchorElement) || !opensAppPage(new URL(link.href))) return
            if (link.pathname === '/settings' && link.target === '_blank') return
            if (checkNotebookScope()) event.preventDefault()
        }, { capture: true, signal: listener.signal })
        void getAuthToken().catch(() => {}).finally(() => {
            if (listener.signal.aborted) return
            if (!scoped && notebookRelay === connection().cloudUrl) notebookOwner ??= localPreferenceOwner()
            checkNotebookScope()
            notebookAccountChecked = true
        })
        return () => {
            listener.abort()
            notebookLifetime.abort()
        }
    })

    let docs = $state<DocumentInfo[]>([])
    const doc = $derived(docs.find((d) => d.id === docId) ?? null)
    $effect(() => {
        if (!notebookReady || notebookReloadRequired) return
        // The header and canvas share both the cache and the fresh request.
        docs = readCachedDocumentList() ?? []
        const source = transport()
        let disposed = false
        const refresh = () => {
            void cachedDocuments(source).then((next) => {
                if (!disposed && !checkNotebookScope()) docs = next
            }).catch(() => {})
        }
        refresh()
        const unsubscribe = source.subscribeDocList(refresh)
        return () => {
            disposed = true
            unsubscribe()
        }
    })

    const pageIndex = $derived(doc?.pages.findIndex((p) => p.id === pageId) ?? -1)
    // Back into the folder this doc lives in, not the library root ('' and
    // 'trash' mean root).
    const backHref = $derived(
        doc?.parent && doc.parent !== 'trash'
            ? `/library?folder=${encodeURIComponent(doc.parent)}`
            : '/library',
    )
</script>

<div aria-hidden="true" class="notebook-desk wf-editor-surface pointer-events-none fixed inset-0"></div>

<header
    inert={scopeChanged || notebookReloadRequired || !notebookReady}
    class:invisible={!notebookReady || notebookReloadRequired}
    class="notebook-header"
>
    <a class="files-link" href={backHref} aria-label="Back to Files" title="Back to Files">
        <span class="wf-wordmark">weft</span>
        <span class="files-label"><FolderOpen size={16} aria-hidden="true" />Files</span>
    </a>
    {#if doc}
        <ChevronRight size={13} class="path-separator" aria-hidden="true" />
        <h1 class="notebook-name" title={doc.name}>{doc.name}</h1>
        {#if doc.pages.length > 1 && pageIndex >= 0}
            <nav class="page-controls" data-testid="page-strip" aria-label="Notebook pages">
                {#if pageIndex > 0}
                    <a href={`/app/${docId}/${doc.pages[pageIndex - 1].id}`} aria-label="Previous page" title="Previous page">
                        <ChevronLeft size={16} aria-hidden="true" />
                    </a>
                {/if}
                <span aria-label={`Page ${pageIndex + 1} of ${doc.pages.length}`}>{pageIndex + 1} / {doc.pages.length}</span>
                {#if pageIndex + 1 < doc.pages.length}
                    <a href={`/app/${docId}/${doc.pages[pageIndex + 1].id}`} aria-label="Next page" title="Next page">
                        <ChevronRight size={16} aria-hidden="true" />
                    </a>
                {/if}
            </nav>
        {/if}
    {/if}
</header>

<!-- No {#key} here: a page/doc switch must not tear down and rebuild the tldraw
     editor (its mount is the dominant open cost). Editor persists across
     navigations and swaps only the page content on docId/pageId change. -->
<div class="notebook-workspace" inert={scopeChanged || reconnectRequired || notebookReloadRequired} class:invisible={scopeChanged || reconnectRequired || notebookReloadRequired}>
    {#if notebookReady}
        <Editor {docId} {pageId} {replica}
            templateName={scopeChanged || reconnectRequired || notebookReloadRequired ? undefined : doc?.pages[pageIndex]?.template}
        />
    {/if}
</div>

{#if scopeChanged || reconnectRequired || notebookReloadRequired || !notebookReady}
    <p role="status"
        class="notebook-status fixed top-14 left-1/2 z-[252] w-max max-w-[calc(100vw-2rem)] -translate-x-1/2 border px-3 py-2 text-sm"
    >
        {#if notebookReloadRequired}
            Notebook paused because the connection changed.
            <button type="button" class="underline" onclick={() => window.location.reload()}>Reload to reopen</button>
        {:else if scopeChanged}
            Notebook paused because the connection changed.
            <a class="underline" href="/settings" target="_blank" rel="noopener">Open Settings in a new tab</a>
            to select the original relay and account.
        {:else if !notebookReady}
            {#if notebookAccountChecked}
                Sign in to open this notebook.
                <a class="underline" href="/settings">Open Settings</a>
            {:else}
                Checking notebook account…
            {/if}
        {:else}
            Original connection selected. Switch pages or return to Files to reopen this notebook.
        {/if}
    </p>
{/if}

<style>
    .notebook-desk, .notebook-workspace {
        --wf-editor-header-height: 56px;
    }
    .notebook-desk::before {
        content: '';
        display: block;
        height: var(--wf-editor-header-height);
        background: var(--wf-chrome);
        border-bottom: 1px solid var(--wf-line);
    }
    .notebook-header {
        position: fixed;
        inset: 0 50% auto 0;
        z-index: 250;
        display: flex;
        align-items: center;
        gap: 10px;
        height: 56px;
        padding: 0 12px;
        color: var(--wf-ink);
        font: 550 13px/1.3 var(--wf-ui-font);
    }
    .files-link, .files-label, .page-controls, .page-controls a {
        display: inline-flex;
        align-items: center;
    }
    .files-link {
        flex: none;
        gap: 12px;
        min-height: 38px;
        color: var(--wf-secondary);
    }
    .files-link:hover .files-label, .page-controls a:hover {
        color: var(--wf-accent);
        background: var(--wf-accent-wash);
    }
    .files-link .wf-wordmark {
        color: var(--wf-ink);
        font: 500 22px/1 var(--font-mono);
        letter-spacing: -0.055em;
    }
    .files-label {
        gap: 6px;
        padding: 7px 8px;
        border-radius: 6px;
    }
    .notebook-header :global(.path-separator) {
        color: var(--wf-muted);
        flex: none;
    }
    .notebook-name {
        min-width: 0;
        font-size: 15px;
        font-weight: 650;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .page-controls {
        flex: none;
        gap: 2px;
        margin-inline-start: 4px;
        padding-inline-start: 8px;
        border-inline-start: 1px solid var(--wf-line);
        font: 500 11px/1.3 var(--font-mono);
        font-variant-numeric: tabular-nums;
        color: var(--wf-secondary);
    }
    .page-controls span { padding: 0 5px; }
    .page-controls a {
        justify-content: center;
        width: 34px;
        height: 34px;
        border-radius: 6px;
    }
    .notebook-header a:focus-visible {
        outline: 2px solid var(--wf-accent);
        outline-offset: 2px;
        border-radius: 6px;
    }
    .notebook-status {
        border-color: var(--wf-line);
        border-radius: var(--wf-ui-radius);
        background: var(--wf-control);
        color: var(--wf-ink);
        font-family: var(--wf-ui-font);
    }
    .notebook-workspace :global(.wf-editor-root),
    .notebook-workspace :global(.wf-editor-opening.wf-editor-surface) {
        top: var(--wf-editor-header-height);
    }
    @media (max-width: 840px) {
        .notebook-desk, .notebook-workspace { --wf-editor-header-height: 92px; }
        .notebook-header { right: 0; height: 48px; padding-inline: 12px; }
        .notebook-desk::after {
            position: absolute;
            inset: 47px 12px auto;
            border-top: 1px solid var(--wf-rule);
            content: '';
        }
        .page-controls { margin-inline-start: auto; }
    }
    @media (max-width: 550px) {
        .notebook-header { gap: 6px; }
        .files-link { gap: 6px; }
        .files-label { padding-inline: 7px; }
        .files-label :global(svg) { display: none; }
        .page-controls a { width: 32px; }
        .page-controls span { padding-inline: 2px; }
    }
</style>
