<script lang="ts">
    import { onMount, untrack } from 'svelte'
    import { afterNavigate, beforeNavigate } from '$app/navigation'
    import { page } from '$app/state'
    import Editor from '$lib/Editor.svelte'
    import { cachedDocuments, resetTransport, transport } from '$lib/transport'
    import { readCachedDocumentList } from '$lib/library-cache'
    import { getAuthToken, guardedPageScope, isKnownSignedOut, libraryViewScope, localPreferenceOwner, watchGuardedPageScope, type GuardedPageScope } from '$lib/auth'
    import { clerkPublishableKey, connection, watchRelayChange } from '$lib/settings'
    import type { DocumentInfo } from '@weft/sync-engine'
    import { documentAvailability, fetchFromTablet, readCachedSyncWindow, readSyncWindow, syncWindowKnownInactive } from '$lib/sync-window'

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

    type OpenState = 'checking' | 'fetching' | 'blocked' | 'restore-unavailable' | 'ready'
    let windowOpen = $state<{ docId: string; state: OpenState; fresh?: boolean } | null>(null)
    let windowRetry = $state(0)
    const availability = $derived(windowOpen?.docId === docId ? windowOpen : null)
    const waitingForAvailability = $derived(availability?.state === 'checking')
    const showEditor = $derived(notebookReady &&
        (!availability || waitingForAvailability || availability.state === 'ready'))

    $effect.pre(() => {
        if (!notebookReady || notebookReloadRequired || scopeChanged || reconnectRequired) return
        const accountChecked = notebookAccountChecked
        const id = docId
        const retry = windowRetry
        const scope = libraryViewScope()
        if (!scope) {
            windowOpen = { docId: id, state: 'ready' }
            return
        }
        const lifetime = new AbortController()
        const { signal } = lifetime
        const current = () => !signal.aborted && libraryViewScope() === scope && !checkNotebookScope()
        const set = (state: OpenState, fresh = false) => {
            if (current()) windowOpen = { docId: id, state, fresh }
        }
        const cached = readCachedSyncWindow(scope)
        const entry = untrack(() => readCachedDocumentList(scope)?.find(item => item.id === id))
        const cachedClosed = documentAvailability(cached, id) ?? entry?.availability
        if (!accountChecked) {
            // The editor can initialize its owner-neutral shell while Clerk
            // is pending. A known tablet-only page must still wait for fetch.
            set(cachedClosed ? 'fetching' : 'ready')
            return
        }
        if (!cachedClosed && syncWindowKnownInactive(scope)) {
            set('ready')
            return
        }
        set(cachedClosed ? 'fetching' : 'checking')

        void (async () => {
            let status: Awaited<ReturnType<typeof readSyncWindow>>
            try {
                status = await readSyncWindow(scope, signal, !!cachedClosed)
            } catch {
                // A known ready notebook can still use its offline replica.
                // A known closed notebook must never fall through to it.
                set(cachedClosed || (cached?.enabled && !entry) ? 'blocked' : 'ready')
                return
            }
            if (!current()) return
            if (!status) {
                set(cachedClosed ? 'blocked' : 'ready')
                return
            }
            const closed = documentAvailability(status, id)

            if (!closed) {
                set('ready', status.enabled || !!cachedClosed)
                return
            }
            set('fetching')
            try {
                if (closed !== 'fetching' || retry > 0) {
                    const result = await fetchFromTablet(scope, id, signal)
                    if (result === 'ready') {
                        void readSyncWindow(scope, signal).catch(() => {})
                        set('ready', true)
                        return
                    }
                    if (result === 'on-tablet') {
                        set('restore-unavailable')
                        return
                    }
                }
                for (let attempt = 0; current() && attempt < 20; attempt++) {
                    await new Promise<void>(resolve => setTimeout(resolve, 3_000))
                    if (!current()) return
                    const next = await readSyncWindow(scope, signal)
                    if (!next) break
                    const nextAvailability = documentAvailability(next, id)
                    if (!nextAvailability) {
                        set('ready', true)
                        return
                    }
                    // A failed transfer can return the entry to its original state.
                    if (nextAvailability === 'on-tablet') break
                }
            } catch {
                // The same notebook can be requested again when the tablet connects.
            }
            set('blocked')
        })()
        return () => lifetime.abort()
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

<div aria-hidden="true" class="wf-editor-surface pointer-events-none fixed inset-0"></div>

<!-- top-center: tldraw owns top-left (toolbar) and top-right (style panel) -->
<div
    inert={scopeChanged || notebookReloadRequired || !notebookReady}
    class:invisible={!notebookReady || notebookReloadRequired}
    class="fixed top-2 left-1/2 z-[250] flex max-w-[calc(100vw-16px)] -translate-x-1/2 flex-nowrap items-center gap-2 overflow-hidden border px-3 py-1.5 whitespace-nowrap sm:gap-3"
    style="border-color: var(--gray-3); border-radius: var(--radius); background: color-mix(in srgb, var(--gray-1) 96%, transparent)"
>
    <a
        href={backHref}
        class="wf-nav"
    >
        ← Files
    </a>
    {#if doc}
        <span class="h-3.5 w-px" style="background: var(--gray-3)"></span>
        <span class="max-w-24 truncate text-[13px] sm:max-w-48" style="color: var(--gray-f)">{doc.name}</span>
        {#if doc.pages.length > 1}
            <nav class="flex items-center gap-2" data-testid="page-strip">
                {#if pageIndex > 0}
                    <a
                        class="wf-nav px-1 text-[15px] leading-none"
                        href={`/app/${docId}/${doc.pages[pageIndex - 1].id}`}>‹</a
                    >
                {/if}
                <span class="text-[11px]" style="color: var(--gray-7)">{pageIndex + 1} / {doc.pages.length}</span>
                {#if pageIndex >= 0 && pageIndex < doc.pages.length - 1}
                    <a
                        class="wf-nav px-1 text-[15px] leading-none"
                        href={`/app/${docId}/${doc.pages[pageIndex + 1].id}`}>›</a
                    >
                {/if}
            </nav>
        {/if}
    {/if}
</div>

<!-- No {#key} here: a page/doc switch must not tear down and rebuild the tldraw
     editor (its mount is the dominant open cost). Editor persists across
     navigations and swaps only the page content on docId/pageId change. -->
<div inert={scopeChanged || reconnectRequired || notebookReloadRequired || waitingForAvailability}
    class:invisible={scopeChanged || reconnectRequired || notebookReloadRequired || waitingForAvailability}>
    {#if showEditor}
        <Editor {docId} {pageId} {replica} requireFreshBootstrap={availability?.fresh ?? false}
            templateName={scopeChanged || reconnectRequired || notebookReloadRequired ? undefined : doc?.pages[pageIndex]?.template}
        />
    {/if}
</div>

{#if scopeChanged || reconnectRequired || notebookReloadRequired || !notebookReady}
    <p role="status"
        class="fixed top-14 left-1/2 z-[250] w-max max-w-[calc(100vw-2rem)] -translate-x-1/2 border px-3 py-2 text-sm"
        style="border-color: var(--gray-3); background: var(--gray-1)"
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

{#if notebookReady && !scopeChanged && !reconnectRequired && !notebookReloadRequired && availability && availability.state !== 'ready'}
    <p role="status"
        class="fixed top-14 left-1/2 z-[250] w-max max-w-[calc(100vw-2rem)] -translate-x-1/2 border px-3 py-2 text-sm"
        style="border-color: var(--gray-3); background: var(--gray-1)"
    >
        {#if availability?.state === 'fetching'}
            Fetching this notebook from your tablet… Keep it awake and connected to Wi-Fi.
        {:else if availability?.state === 'blocked' || availability?.state === 'restore-unavailable'}
            {#if availability.state === 'blocked'}
                This notebook needs your tablet. Wake it, connect it to Wi-Fi, and try again.
            {:else}
                Weft couldn’t restore this notebook right now.
            {/if}
            <button class="underline" type="button" onclick={() => windowRetry++}>Try again</button>
        {:else}
            Checking notebook availability…
        {/if}
    </p>
{/if}
