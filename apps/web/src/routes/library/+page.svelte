<script lang="ts">
    import { onMount, tick } from 'svelte'
    import FolderIcon from '@lucide/svelte/icons/folder'
    import EllipsisIcon from '@lucide/svelte/icons/ellipsis'
    import NotebookIcon from '@lucide/svelte/icons/notebook'
    import FileTextIcon from '@lucide/svelte/icons/file-text'
    import BookOpenIcon from '@lucide/svelte/icons/book-open'
    import { navigating, page } from '$app/state'
    import { replaceState } from '$app/navigation'
    import { transport, cachedDocuments, scopedDocuments, LibrarySelectionChanged } from '$lib/transport'
    import { clerkPublishableKey, connection, watchRelayChange } from '$lib/settings'
    import { readCachedDocumentList } from '$lib/library-cache'
    import { loadNotebookEditor } from '$lib/loadNotebookEditor'
    import { clerkEnabled, signIn, signOut, ensureClerk, isKnownSignedOut, libraryViewScope, libraryUserLabel } from '$lib/auth'
    import { EngineFailure, type DocumentInfo } from '@weft/sync-engine'
    import DuplicateRecovery from '$lib/components/DuplicateRecovery.svelte'
    import AuthImg from '$lib/components/AuthImg.svelte'
    import { clearAssetMisses, clearThumbnailMiss } from '$lib/authedAsset'
    import StorageBanner from '$lib/components/StorageBanner.svelte'

    let docs = $state<DocumentInfo[]>([])
    let error = $state<string | null>(null)
    let unauthorized = $state(false)
    let loaded = $state(false)
    let thumbnailRefresh = $state(0)
    const openingNotebook = $derived(navigating.to?.route.id === '/app/[doc]/[page]')
    let beforeCoverRevalidate = $state<Promise<void> | undefined>(undefined)
    // The open folder lives in the URL (?folder=...) so leaving for a note and
    // returning lands in the same folder.
    let currentFolder = $state(page.url.searchParams.get('folder') ?? '')
    const setFolder = (id: string) => {
        currentFolder = id
        optionsTrigger = null
        const url = new URL(page.url)
        if (id) url.searchParams.set('folder', id)
        else url.searchParams.delete('folder')
        replaceState(url, {})
    }
    let userLabel = $state<string | null>(null)
    let setupFlow = $state(page.url.searchParams.get('setup') === '1')
    const setupMessages = {
        checking: ['Checking your tablet…', 'Checking whether a tablet has reached Weft.'],
        'not-started': ['Set up your tablet to sync', 'Connect your reMarkable to this account to see its notebooks here.'],
        waiting: ['Waiting for your tablet', 'A setup command exists for this account. Run it if you haven’t yet, then keep your tablet awake and on Wi-Fi.'],
        active: ['A tablet reached Weft', 'No notebooks have appeared yet. The first upload can take a while. If your tablet has notebooks, check which are included in sync.'],
        contacted: ['Waiting for a tablet check-in', 'A tablet has connected to this account before. If you expect notebooks here, wake it and check its Wi-Fi and sync settings.'],
        unavailable: ['No notebooks in Weft yet', 'We couldn’t check tablet status. If you just set it up, leave it awake and on Wi-Fi and check again.'],
    } as const
    let setupState = $state<keyof typeof setupMessages>('checking')
    let checkAgain = () => {}

    function finishSetupView() {
        setupFlow = false
        const url = new URL(page.url)
        url.searchParams.delete('setup')
        replaceState(url, {})
    }

    let viewScope = $state<string | null>(null)
    let editorLoadStarted = false
    $effect(() => {
        if (editorLoadStarted || !loaded || !viewScope || !docs.some(doc => doc.pages.length > 0)) return
        const start = () => {
            editorLoadStarted = true
            void loadNotebookEditor().catch(() => {})
        }
        if (openingNotebook) {
            start()
            return
        }
        // Let the library paint before starting the shared editor download.
        let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(start) })
        return () => cancelAnimationFrame(frame)
    })
    let duplicateTarget = $state<DocumentInfo | null>(null)
    let checkingAccount = $state(true)
    let signingOut = $state(false)
    let leaving = () => {}
    let rejectedScope: string | null = null

    function watchThumbnail(path: string, onChange: () => void) {
        return transport().subscribeThumbnail(path, scope => {
            if (signingOut || viewScope !== scope || libraryViewScope() !== scope) return
            clearThumbnailMiss(path, scope)
            onChange()
        })
    }

    function paintSelectedAccount() {
        const scope = libraryViewScope()
        if (scope !== null && scope === rejectedScope) return
        userLabel = libraryUserLabel(scope)
        if (viewScope !== scope) {
            duplicateTarget = null
            moveTarget = null
            optionsTrigger = null
            viewScope = scope
            setupState = 'checking'
            const cached = readCachedDocumentList(scope)
            docs = cached ?? []
            loaded = cached !== null
            if (scope !== null) {
                unauthorized = false
                error = null
            }
        }
    }

    async function loadDocuments(source = transport(), refresh = false, signal?: AbortSignal) {
        const startedScope = libraryViewScope()
        try {
            const { scope, docs: fresh } = await scopedDocuments(source, refresh)
            if (signal?.aborted || signingOut || scope !== libraryViewScope()) return
            rejectedScope = null
            paintSelectedAccount()
            docs = fresh
            unauthorized = false
            error = null
            loaded = true
        } catch (failure) {
            if (signal?.aborted || signingOut || failure instanceof LibrarySelectionChanged ||
                (startedScope !== null && startedScope !== libraryViewScope())) return
            const wasUnauthorized = failure instanceof EngineFailure && failure.error._tag === 'Unauthorized'
            unauthorized = wasUnauthorized
            if (wasUnauthorized) {
                rejectedScope = libraryViewScope()
                docs = []
                viewScope = null
                userLabel = null
            }
            error = String(failure)
            loaded = true
        }
    }

    onMount(() => {
        const relayWatcher = new AbortController()
        const reopen = () => {
            relayWatcher.abort()
            cancelAnimationFrame(accountFrame)
            docs = []
            viewScope = null
            userLabel = null
            location.reload()
        }
        leaving = () => relayWatcher.abort()
        watchRelayChange(reopen, relayWatcher.signal)
        const source = transport()
        const signal = relayWatcher.signal
        let checkingSetup = false
        let olderRelay = false
        const refreshLibrary = async (refresh = false) => {
            await loadDocuments(source, refresh, signal)
            const scope = viewScope
            if (signal.aborted || !scope || scope !== libraryViewScope() ||
                error || docs.length || checkingSetup || olderRelay) return
            checkingSetup = true
            try {
                const status = await source.tabletSetup(signal, token => !!token && libraryViewScope(token) === scope)
                if (signal.aborted || scope !== libraryViewScope()) return
                olderRelay = status === null
                setupState = status ? (status.active ? 'active' : status.state) : 'unavailable'
            } catch {
                if (!signal.aborted && scope === libraryViewScope()) setupState = 'unavailable'
            } finally {
                checkingSetup = false
            }
        }
        checkAgain = () => void refreshLibrary(true)
        // A warm cover can paint immediately. Give the first socket catch-up
        // a short chance to replace, rather than duplicate, its background
        // GET. Missing images never wait; a slow/absent socket cannot stall a
        // warm revalidation once this deadline has passed.
        let allowCoverValidation = () => {}
        beforeCoverRevalidate = new Promise<void>(resolve => (allowCoverValidation = resolve))
        const coverDeadline = setTimeout(allowCoverValidation, 120)
        const revalidateCovers = () => {
            clearTimeout(coverDeadline)
            allowCoverValidation()
        }
        if (source.pageEventsConnection) revalidateCovers()
        const checkAccount = (readNewAccount = false) => {
            if (relayWatcher.signal.aborted) return
            const previous = viewScope
            const next = libraryViewScope()
            if (previous !== null && next !== previous && (next !== null || isKnownSignedOut())) reopen()
            else {
                paintSelectedAccount()
                if (readNewAccount && next !== null && next !== previous && next !== rejectedScope) {
                    void refreshLibrary()
                }
            }
        }
        const provider = clerkPublishableKey()
        window.addEventListener('storage', () => {
            if (clerkPublishableKey() !== provider) reopen()
            else checkAccount(true)
        }, { signal: relayWatcher.signal })
        clearAssetMisses()
        paintSelectedAccount()
        let firstReadSettled = false
        void refreshLibrary().finally(() => (firstReadSettled = true))
        let stopAccountWatch: void | (() => void)
        let accountFrame = 0
        if (clerkEnabled()) {
            const watchAccount = () => void ensureClerk().then((clerk) => {
                if (relayWatcher.signal.aborted) return
                // The SDK can confirm the same owner before a fresh token
                // or library GET finishes. Reuse just that owner's cache now.
                checkAccount(firstReadSettled)
                if (!relayWatcher.signal.aborted) stopAccountWatch = clerk?.addListener(() => checkAccount(true))
            }).catch(() => {}).finally(() => {
                if (!relayWatcher.signal.aborted) checkingAccount = false
            })
            // A valid tab session already scopes the saved library. Let it
            // paint before loading the account controls in that case.
            if (viewScope && loaded) {
                accountFrame = requestAnimationFrame(() => { accountFrame = requestAnimationFrame(watchAccount) })
            } else watchAccount()
        } else checkingAccount = false
        const unsubscribe = source.subscribeDocList(() => {
            // New content may include thumbnails that previously 404'd.
            clearAssetMisses()
            thumbnailRefresh++
            revalidateCovers()
            void refreshLibrary()
        })
        // The doc-list socket is the normal update path. During guided setup,
        // also check briefly in the foreground if that connection is blocked.
        const deadline = Date.now() + 120_000
        const setupTimer = setupFlow ? window.setInterval(() => {
            if (!setupFlow || docs.length || unauthorized || Date.now() >= deadline) {
                window.clearInterval(setupTimer)
            } else if (!document.hidden) {
                void refreshLibrary()
            }
        }, 10_000) : undefined
        window.addEventListener('online', () => void refreshLibrary(), { signal })
        document.addEventListener('visibilitychange', () => {
            if (setupFlow && !docs.length && !document.hidden) void refreshLibrary()
        }, { signal })
        return () => {
            relayWatcher.abort()
            cancelAnimationFrame(accountFrame)
            window.clearInterval(setupTimer)
            revalidateCovers()
            stopAccountWatch?.()
            unsubscribe()
        }
    })

    function leaveAccount() {
        signingOut = true
        leaving()
        docs = []
        viewScope = null
        userLabel = null
        loaded = false
        void signOut().catch(() => {}).finally(() => location.reload())
    }

    // Folders sit above the documents and sort alphabetically, matching the tablet.
    const folders = $derived(
        docs
            .filter((d) => d.type === 'folder' && d.parent === currentFolder)
            .sort((a, b) => a.name.localeCompare(b.name)),
    )

    // Sort mode mirrors the tablet's home-screen options, default "Last
    // modified" to match the tablet. Persisted per-browser.
    type SortMode = 'lastModified' | 'lastOpened' | 'created' | 'name' | 'pages' | 'size'
    const SORT_LABELS: Record<SortMode, string> = {
        lastModified: 'Last modified',
        lastOpened: 'Last opened',
        created: 'Date created',
        name: 'Name',
        pages: 'Page count',
        size: 'File size',
    }
    let sortMode = $state<SortMode>('lastModified')
    onMount(() => {
        const saved = localStorage.getItem('weft-library-sort')
        if (saved && saved in SORT_LABELS) {
            sortMode = saved as SortMode
            if (sortMode === 'size') void loadSizes()
        }
    })
    function setSort(mode: SortMode) {
        sortMode = mode
        try {
            localStorage.setItem('weft-library-sort', mode)
        } catch {
            // best-effort
        }
        if (mode === 'size') void loadSizes()
    }
    // Per-doc byte sizes for the "File size" sort, fetched lazily from the
    // usage breakdown only when needed.
    let sizes = $state<Map<string, number>>(new Map())
    let sizesLoaded = false
    async function loadSizes() {
        if (sizesLoaded || connection().mode !== 'cloud') return
        sizesLoaded = true
        try {
            const { apiBase } = await import('$lib/settings')
            const { authHeaders } = await import('$lib/authedAsset')
            const r = await fetch(`${apiBase()}/api/usage/breakdown`, { headers: await authHeaders() })
            if (!r.ok) return
            const body = (await r.json()) as { docs: { doc: string; totalBytes: number }[] }
            sizes = new Map(body.docs.map((d) => [d.doc, d.totalBytes]))
        } catch {
            sizesLoaded = false // allow a retry
        }
    }
    // Move = drag a notebook onto a folder card (or "library" in the breadcrumb
    // for root). A partial doc-list PUT; the daemon moves it on-device on its
    // next pull.
    let dragId = $state<string | null>(null)
    let dropTarget = $state<string | null>(null)
    let optionsTrigger = $state<HTMLButtonElement | null>(null)
    let recoveryTrigger: HTMLButtonElement | null = null

    function dismissNotebookOptions(event: PointerEvent | FocusEvent) {
        if (!optionsTrigger || !(event.target instanceof Node)) return
        if (!optionsTrigger.parentElement?.contains(event.target)) optionsTrigger = null
    }

    function closeNotebookOptions() {
        const trigger = optionsTrigger
        optionsTrigger = null
        trigger?.focus()
        return trigger
    }

    function dismissOptionsOnEscape(event: KeyboardEvent) {
        if (event.key !== 'Escape' || !optionsTrigger) return
        event.preventDefault()
        closeNotebookOptions()
    }

    async function closeRecovery() {
        duplicateTarget = null
        await tick()
        recoveryTrigger?.focus()
        recoveryTrigger = null
    }

    // "Move to…" dialog: works at any folder depth and on touch devices, where
    // drag-and-drop can't reach nested targets.
    let moveTarget = $state<DocumentInfo | null>(null)
    let moveExpanded = $state<Set<string>>(new Set())
    const folderChildren = $derived.by(() => {
        const m = new Map<string, DocumentInfo[]>()
        for (const d of docs) {
            if (d.type !== 'folder') continue
            const parent = docs.some((x) => x.id === d.parent) ? d.parent : ''
            const list = m.get(parent) ?? []
            list.push(d)
            m.set(parent, list)
        }
        for (const list of m.values()) list.sort((a, b) => a.name.localeCompare(b.name))
        return m
    })
    function toggleMoveExpanded(id: string) {
        const next = new Set(moveExpanded)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        moveExpanded = next
    }
    function showMoveDialog(dialog: HTMLDialogElement) {
        dialog.showModal()
        return { destroy: () => dialog.close() }
    }

    async function pickMoveDestination(parent: string) {
        const doc = moveTarget
        moveTarget = null
        if (doc) await moveDoc(doc.id, parent)
    }

    // New notebook / folder via an inline name field. The daemon materializes
    // the xochitl files on the tablet; refetch so the new item shows at once.
    let creating = $state<'notebook' | 'folder' | null>(null)
    let newName = $state('')
    let creatingBusy = $state(false)
    let createError = $state('')
    let createNotebookButton: HTMLButtonElement | undefined = $state()
    let createFolderButton: HTMLButtonElement | undefined = $state()

    function startCreate(kind: 'notebook' | 'folder') {
        creating = kind
        newName = ''
        createError = ''
    }

    async function closeCreate() {
        const kind = creating
        creating = null
        await tick()
        const trigger = kind === 'folder' ? createFolderButton : createNotebookButton
        trigger?.focus()
    }

    async function submitCreate() {
        if (!creating || creatingBusy) return
        const kind = creating
        const name = newName.trim()
        creatingBusy = true
        createError = ''
        try {
            const { apiBase } = await import('$lib/settings')
            const { authHeaders } = await import('$lib/authedAsset')
            const r = await fetch(`${apiBase()}/api/documents/new`, {
                method: 'POST',
                headers: { ...(await authHeaders()), 'content-type': 'application/json' },
                body: JSON.stringify({ name, kind, parent: currentFolder }),
            })
            if (!r.ok) {
                const details = await r.json().catch(() => null) as { error?: string } | null
                createError = details?.error || `Couldn’t create the ${kind}. Try again.`
                return
            }
            await closeCreate()
            docs = await cachedDocuments(transport(), true).catch(() => docs)
        } catch {
            createError = `Couldn’t create the ${kind}. Try again.`
        } finally {
            creatingBusy = false
        }
    }
    // Import: drop .rm files on the library to create one notebook per file in
    // the current folder. Reacts only to OS file drags; the move drag carries
    // text/plain (never Files), so the paths can't collide. Depth counter
    // because dragleave fires on every child.
    let fileDragDepth = $state(0)
    let importBusy = $state<string | null>(null)
    let importErrors = $state<string[]>([])
    const isFileDrag = (e: DragEvent) =>
        !dragId && !!e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')
    async function importFiles(files: File[]) {
        importErrors = []
        const rm = files.filter((f) => f.name.toLowerCase().endsWith('.rm'))
        if (rm.length < files.length) {
            const n = files.length - rm.length
            importErrors = [...importErrors, `${n} file${n === 1 ? '' : 's'} skipped, only .rm files import`]
        }
        if (!rm.length) return
        const { apiBase } = await import('$lib/settings')
        const { authHeaders } = await import('$lib/authedAsset')
        for (const f of rm) {
            importBusy = f.name
            try {
                const q = new URLSearchParams({
                    name: f.name.replace(/\.rm$/i, ''),
                    parent: currentFolder,
                })
                const r = await fetch(`${apiBase()}/api/documents/import?${q}`, {
                    method: 'POST',
                    headers: { ...(await authHeaders()), 'content-type': 'application/octet-stream' },
                    body: await f.arrayBuffer(),
                })
                if (!r.ok) {
                    const msg = ((await r.json().catch(() => null)) as { error?: string } | null)?.error
                    importErrors = [...importErrors, `${f.name}: ${msg ?? `import failed (${r.status})`}`]
                }
            } catch {
                importErrors = [...importErrors, `${f.name}: import failed`]
            }
        }
        importBusy = null
        docs = await cachedDocuments(transport(), true).catch(() => docs)
    }

    async function moveDoc(id: string, parent: string) {
        const cached = docs.find((d) => d.id === id)
        if (!cached || cached.parent === parent) return
        // Never move a folder into itself or a descendant (parent cycle). The
        // server clamps cycles to root, but catching it here avoids an
        // optimistic UI flip that reverts on the next fetch.
        if (cached.type === 'folder') {
            const byId = new Map(docs.map((d) => [d.id, d]))
            const seen = new Set<string>()
            let p: string | undefined = parent
            while (p && !seen.has(p)) {
                if (p === id) return // target sits under the folder being moved
                seen.add(p)
                p = byId.get(p)?.parent
            }
        }
        const { apiBase } = await import('$lib/settings')
        const { authHeaders } = await import('$lib/authedAsset')
        // Reflect the move in the grid immediately, not after the round-trip.
        // The doc-list is whole-doc LWW on the server, so the PUT below only
        // persists; the UI can lead. Revert to prevParent if the PUT fails.
        const prevParent = cached.parent
        docs = docs.map((d) => (d.id === id ? { ...d, parent } : d))
        // Base the PUT on the doc's CURRENT server state, not the cached grid
        // copy. The server merge is whole-doc LWW on lastModified, so PUTting a
        // stale cached doc stamped "now" would revert any newer tablet state we
        // haven't pulled yet — e.g. a rename the tablet just made (#76). Refetch
        // fresh, then change only `parent`. (A sub-second window remains if the
        // tablet edits again between this fetch and the PUT; closing it fully
        // needs the movable-tree CRDT follow-up, #80.)
        let doc = { ...cached, parent }
        try {
            const fresh = await cachedDocuments(transport(), true)
            const f = fresh.find((d) => d.id === id)
            if (!f) {
                docs = fresh // deleted on the tablet meanwhile — adopt server truth
                return
            }
            // adopt fresh fields for everything, but KEEP our optimistic parent
            // on the moved doc so the grid doesn't flicker back mid-flight
            docs = fresh.map((d) => (d.id === id ? { ...d, parent } : d))
            doc = { ...f, parent }
        } catch {
            // offline / fetch failed: fall back to the cached copy. There is no
            // fresher server state reachable to clobber, so this is best-effort.
        }
        // #80: claim ONLY the parent field (fieldStamps) — the carried name
        // must not win over a concurrent tablet rename. lastModified still
        // bumps so the daemon's device-ward apply fires.
        const now = Date.now()
        const r = await fetch(`${apiBase()}/api/documents`, {
            method: 'PUT',
            headers: { ...(await authHeaders()), 'content-type': 'application/json' },
            body: JSON.stringify({
                documents: [
                    { ...doc, parent, lastModified: now, fieldStamps: { parent: now } },
                ],
            }),
        })
        if (!r.ok) {
            // persist failed: undo the optimistic move so the grid matches reality
            docs = docs.map((d) => (d.id === id ? { ...d, parent: prevParent } : d))
        }
    }
    const notebooks = $derived.by(() => {
        const list = docs.filter((d) => d.type !== 'folder' && d.parent === currentFolder)
        const byName = (a: DocumentInfo, b: DocumentInfo) => a.name.localeCompare(b.name)
        // recency/count sorts are DESC (newest/biggest first); name is ASC.
        // Name is the stable tiebreak so equal keys have a deterministic order.
        const desc = (key: (d: DocumentInfo) => number) => (a: DocumentInfo, b: DocumentInfo) =>
            key(b) - key(a) || byName(a, b)
        switch (sortMode) {
            case 'name':
                return list.sort(byName)
            case 'lastOpened':
                return list.sort(desc((d) => d.lastOpened ?? 0))
            case 'created':
                return list.sort(desc((d) => d.createdTime ?? 0))
            case 'pages':
                return list.sort(desc((d) => d.pages.length))
            case 'size':
                return list.sort(desc((d) => sizes.get(d.id) ?? 0))
            case 'lastModified':
            default:
                return list.sort(desc((d) => d.lastModified ?? 0))
        }
    })
    const breadcrumb = $derived.by(() => {
        const trail: { id: string; name: string }[] = []
        let cursor = currentFolder
        while (cursor) {
            const folder = docs.find((d) => d.id === cursor)
            if (!folder) break
            trail.unshift({ id: folder.id, name: folder.name })
            cursor = folder.parent
        }
        return trail
    })

    function docCount(folderId: string): number {
        return docs.filter((d) => d.parent === folderId).length
    }

    // Show the document metadata being used to sort the library.
    function sortCaption(doc: DocumentInfo): string {
        switch (sortMode) {
            case 'lastOpened':
                return doc.lastOpened ? fmtDate(doc.lastOpened) : 'never opened'
            case 'created':
                return fmtDate(doc.createdTime)
            case 'name':
                return fmtDate(doc.lastModified)
            case 'pages':
                return '' // The page count is already shown on every card.
            case 'size': {
                const b = sizes.get(doc.id)
                return b === undefined ? '' : b >= 1024 ** 2 ? `${(b / 1024 ** 2).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`
            }
            case 'lastModified':
            default:
                return fmtDate(doc.lastModified)
        }
    }

    function fmtDate(ms?: number): string {
        if (!ms) return ''
        return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
    }
</script>

<svelte:window onpointerdown={dismissNotebookOptions} onfocusin={dismissNotebookOptions} />

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
    class="library-shell"
    ondragenter={(e) => {
        if (!viewScope || !isFileDrag(e)) return
        e.preventDefault()
        fileDragDepth += 1
    }}
    ondragover={(e) => {
        if (viewScope && isFileDrag(e)) e.preventDefault()
    }}
    ondragleave={(e) => {
        if (viewScope && isFileDrag(e)) fileDragDepth = Math.max(0, fileDragDepth - 1)
    }}
    ondrop={(e) => {
        if (!viewScope || !isFileDrag(e)) return
        e.preventDefault()
        fileDragDepth = 0
        const files = Array.from(e.dataTransfer?.files ?? [])
        if (files.length) void importFiles(files)
    }}
>
    {#if fileDragDepth > 0}
        <div class="pointer-events-none fixed inset-0 z-[400] flex items-center justify-center" style="background: rgba(0,0,0,0.55)">
            <div class="border px-8 py-6 text-[15px]" style="background: var(--gray-1); border-color: var(--blue); border-radius: var(--radius); color: var(--gray-f)">
                Drop to import{breadcrumb.length ? ` into ${breadcrumb[breadcrumb.length - 1].name}` : ''}
            </div>
        </div>
    {/if}
    <header class="wf-topbar">
        <a href="/" class="wf-wordmark select-none">weft</a>
        <nav class="wf-topnav" aria-label="Account">
            {#if userLabel}
                <span class="account-label" title={userLabel}>{userLabel}</span>
            {/if}
            <a href="/settings" class="wf-nav">Settings</a>
            {#if viewScope && userLabel}
                <button type="button" class="wf-nav cursor-pointer" onclick={leaveAccount}>Sign out</button>
            {:else if checkingAccount}
                <span class="invisible wf-nav" aria-hidden="true">Sign out</span>
            {/if}
        </nav>
    </header>

    {#if viewScope}<StorageBanner />{/if}

    {#if viewScope && (importBusy || importErrors.length)}
        <div class="library-feedback" aria-live="polite">
            {#if importBusy}<p style="color: var(--gray-7)">Importing {importBusy}…</p>{/if}
            {#each importErrors as err (err)}
                <p style="color: var(--red)">{err}</p>
            {/each}
        </div>
    {/if}

    <main class="library-main">
        {#if !loaded}
            <div class="library-state">
                <p class="state-detail" role="status">Loading notebooks…</p>
            </div>
        {:else if unauthorized}
            <section class="library-state">
                <h1>Sign in to see your notebooks</h1>
                <button type="button" onclick={() => void signIn()} class="wf-cta">Go to sign in</button>
            </section>
        {:else if error && docs.length === 0}
            <section class="library-state">
                <h1>Couldn’t load your notebooks.</h1>
                <button type="button" onclick={() => checkAgain()} class="wf-cta">Retry</button>
            </section>
        {:else if viewScope && docs.length === 0}
            <section class="library-state">
                <div role="status">
                    <h1>{setupMessages[setupState][0]}</h1>
                    <p class="state-detail">{setupMessages[setupState][1]}</p>
                </div>
                {#if setupState !== 'checking'}
                    <div class="state-actions">
                        {#if setupState === 'active' || setupState === 'contacted'}
                            <a href="/settings" class="wf-cta">Sync settings</a>
                        {:else}
                            <a href="/install" class="wf-cta">Setup instructions</a>
                        {/if}
                        <button type="button" onclick={() => checkAgain()} class="wf-link cursor-pointer">Check again</button>
                    </div>
                {/if}
            </section>
        {:else if viewScope}
            {#if setupFlow}
                <div class="flex flex-wrap items-baseline justify-between gap-2 pt-4 text-sm text-gray-7">
                    <p>Notebook names can appear before their pages and files finish uploading.</p>
                    <button onclick={finishSetupView} class="wf-link cursor-pointer">Dismiss</button>
                </div>
            {/if}
            <div class="library-heading">
                {#if breadcrumb.length}
                    <nav class="breadcrumb" aria-label="Folder path">
                        <button
                            type="button"
                            class="wf-nav"
                            class:drop-active={dropTarget === '' && !!dragId}
                            onclick={() => setFolder('')}
                            ondragover={(e) => {
                                if (!dragId) return
                                e.preventDefault()
                                dropTarget = ''
                            }}
                            ondragleave={() => (dropTarget = null)}
                            ondrop={(e) => {
                                e.preventDefault()
                                if (dragId) void moveDoc(dragId, '')
                                dragId = null
                                dropTarget = null
                            }}
                        >Library</button>
                        {#each breadcrumb.slice(0, -1) as crumb (crumb.id)}
                            <span aria-hidden="true">/</span>
                            <button type="button" class="wf-nav" onclick={() => setFolder(crumb.id)}>{crumb.name}</button>
                        {/each}
                    </nav>
                {/if}
                <h1>{breadcrumb.at(-1)?.name ?? 'Library'}</h1>
            </div>

            <div class="library-toolbar">
                {#if creating}
                    <form class="library-create" onsubmit={(event) => {
                        event.preventDefault()
                        void submitCreate()
                    }}>
                        <!-- svelte-ignore a11y_autofocus -->
                        <input
                            autofocus
                            bind:value={newName}
                            aria-label={creating === 'folder' ? 'Folder name' : 'Notebook name'}
                            placeholder={creating === 'folder' ? 'Folder name' : 'Notebook name'}
                            disabled={creatingBusy}
                            onkeydown={(e) => {
                                if (e.key === 'Escape' && !creatingBusy) void closeCreate()
                            }}
                            class="library-input"
                        />
                        <button type="submit" class="wf-cta library-control" disabled={creatingBusy}>{creatingBusy ? 'Creating…' : 'Create'}</button>
                        <button type="button" class="wf-nav cursor-pointer" disabled={creatingBusy} onclick={closeCreate}>Cancel</button>
                        {#if createError}<p class="create-error" role="alert">{createError}</p>{/if}
                    </form>
                {:else}
                    <div class="library-create">
                        <button type="button" bind:this={createNotebookButton} class="wf-cta library-control library-primary" onclick={() => startCreate('notebook')}>New notebook</button>
                        <button type="button" bind:this={createFolderButton} class="wf-cta library-control" onclick={() => startCreate('folder')}>New folder</button>
                    </div>
                {/if}
                {#if notebooks.length}
                    <label class="library-sort">
                        <span>Sort</span>
                        <select
                            data-testid="library-sort"
                            value={sortMode}
                            onchange={(e) => setSort(e.currentTarget.value as SortMode)}
                            class="library-input"
                        >
                            {#each Object.entries(SORT_LABELS) as [mode, label] (mode)}
                                <option value={mode}>{label}</option>
                            {/each}
                        </select>
                    </label>
                {/if}
            </div>

            {#if folders.length}
                <section class="library-section" aria-labelledby="library-folders">
                    <h2 id="library-folders" class="section-title">Folders</h2>
                    <div class="folder-list">
                        {#each folders as folder (folder.id)}
                            <button
                                type="button"
                                class="folder"
                                class:drop-active={dropTarget === folder.id}
                                onclick={() => setFolder(folder.id)}
                                ondragover={(e) => {
                                    if (!dragId) return
                                    e.preventDefault()
                                    dropTarget = folder.id
                                }}
                                ondragleave={() => (dropTarget = null)}
                                ondrop={(e) => {
                                    e.preventDefault()
                                    if (dragId) void moveDoc(dragId, folder.id)
                                    dragId = null
                                    dropTarget = null
                                }}
                            >
                                <span class="folder-mark" aria-hidden="true"><FolderIcon size={16} /></span>
                                <span class="folder-name" title={folder.name}>{folder.name}</span>
                                <span class="folder-count">{docCount(folder.id)}<span class="sr-only"> items</span></span>
                            </button>
                        {/each}
                    </div>
                </section>
            {/if}

            {#if notebooks.length}
                <section class="library-section" aria-labelledby="library-documents">
                    <div class="section-heading">
                        <h2 id="library-documents" class="section-title">Documents</h2>
                        <span>{notebooks.length}</span>
                    </div>
                    <div class="notebook-grid">
                        {#each notebooks as doc (doc.id)}
                            {#if doc.pages.length > 0}
                                <!-- Cover = whatever page the TABLET uses as its cover:
                                     the daemon resolves .content coverPageNumber (-1 =
                                     last-visited page, N>=0 = fixed page) to `coverPage`.
                                     We use exactly that, so the web cover always matches
                                     the device. Fall back to page 1 only when the daemon
                                     didn't supply one (older data). No fallthrough to
                                     other pages (that showed a viewed page and caused the
                                     mismatch). (The open link still deep-links to
                                     lastOpenedPage.) -->
                                {@const coverPageId =
                                    (doc.coverPage && doc.pages.some((p) => p.id === doc.coverPage)
                                        ? doc.coverPage
                                        : doc.pages[0].id)}
                                {@const thumbPaths = [
                                    `/api/documents/${doc.id}/pages/${coverPageId}/thumbnail`,
                                ]}
                                {@const caption = sortCaption(doc)}
                                <div class="notebook">
                                    <a
                                        class="notebook-link"
                                        aria-label={doc.name}
                                        href={`/app/${doc.id}/${doc.lastOpenedPage && doc.pages.some((p) => p.id === doc.lastOpenedPage) ? doc.lastOpenedPage : doc.pages[0].id}`}
                                        draggable={true}
                                        ondragstart={(e) => {
                                            dragId = doc.id
                                            e.dataTransfer?.setData('text/plain', doc.id)
                                            if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
                                        }}
                                        ondragend={() => {
                                            dragId = null
                                            dropTarget = null
                                        }}
                                    >
                                        <div class="notebook-cover">
                                            <div class="cover-placeholder" aria-hidden="true">
                                                {#if doc.type === 'notebook'}
                                                    <NotebookIcon size={36} strokeWidth={1.25} />
                                                {:else if doc.type === 'epub'}
                                                    <BookOpenIcon size={36} strokeWidth={1.25} />
                                                {:else}
                                                    <FileTextIcon size={36} strokeWidth={1.25} />
                                                {/if}
                                            </div>
                                            {#key `${viewScope}/${coverPageId}`}
                                                <AuthImg
                                                    paths={thumbPaths}
                                                    refreshKey={thumbnailRefresh}
                                                    paused={openingNotebook}
                                                    beforeRevalidate={beforeCoverRevalidate}
                                                    {watchThumbnail}
                                                    alt=""
                                                    class="absolute inset-0 h-full w-full object-cover object-top"
                                                />
                                            {/key}
                                        </div>
                                        <span class="notebook-name" title={doc.name}>{doc.name}</span>
                                    </a>
                                    <div class="notebook-details">
                                        <div class="notebook-meta">
                                            {#if doc.type !== 'notebook'}<span class="file-kind">{doc.type}</span>{/if}
                                            <span>{doc.pages.length} {doc.pages.length === 1 ? 'page' : 'pages'}</span>
                                            {#if caption}<span>{caption}</span>{/if}
                                        </div>
                                        <div class="notebook-options">
                                            <button
                                                type="button"
                                                class="notebook-options-trigger"
                                                aria-label={`Actions for ${doc.name}`}
                                                aria-expanded={optionsTrigger?.id === `actions-${doc.id}`}
                                                id={`actions-${doc.id}`}
                                                onclick={(event) => {
                                                    const trigger = event.currentTarget
                                                    optionsTrigger = optionsTrigger === trigger ? null : trigger
                                                    trigger.focus()
                                                }}
                                                onkeydown={dismissOptionsOnEscape}
                                            ><EllipsisIcon size={18} aria-hidden="true" /></button>
                                            {#if optionsTrigger?.id === `actions-${doc.id}`}
                                                <div class="notebook-options-list">
                                                    <button
                                                        type="button"
                                                        data-testid={`move-open-${doc.id}`}
                                                        onclick={() => {
                                                            closeNotebookOptions()
                                                            moveTarget = doc
                                                        }}
                                                        onkeydown={dismissOptionsOnEscape}
                                                    >Move…</button>
                                                    {#if doc.type === 'notebook' && doc.pages.length <= 32}
                                                        <button
                                                            type="button"
                                                            aria-label={`Recover shapes for ${doc.name}`}
                                                            onclick={() => {
                                                                recoveryTrigger = closeNotebookOptions()
                                                                duplicateTarget = doc
                                                            }}
                                                            onkeydown={dismissOptionsOnEscape}
                                                        >Recover shapes…</button>
                                                    {/if}
                                                </div>
                                            {/if}
                                        </div>
                                    </div>
                                </div>
                            {:else}
                                <div class="notebook">
                                    <div class="notebook-cover notebook-pending">No pages yet</div>
                                    <span class="notebook-name" title={doc.name}>{doc.name}</span>
                                </div>
                            {/if}
                        {/each}
                    </div>
                </section>
            {:else if !folders.length}
                <p class="folder-empty">This folder is empty.</p>
            {/if}
        {/if}
    </main>

    {#if viewScope && duplicateTarget}
        {#key duplicateTarget}
            <DuplicateRecovery scope={viewScope} target={duplicateTarget} documents={docs} close={closeRecovery} />
        {/key}
    {/if}
    {#if viewScope && moveTarget}
        {#snippet moveNode(items: DocumentInfo[], depth: number)}
            {#each items as f (f.id)}
                <div class="flex items-center gap-1" style={`padding-left: ${depth * 16}px`}>
                    {#if folderChildren.get(f.id)?.length}
                        <button
                            type="button"
                            class="move-expand"
                            aria-label={`${moveExpanded.has(f.id) ? 'Collapse' : 'Expand'} ${f.name}`}
                            aria-expanded={moveExpanded.has(f.id)}
                            onclick={() => toggleMoveExpanded(f.id)}
                        >
                            {moveExpanded.has(f.id) ? '▾' : '▸'}
                        </button>
                    {:else}
                        <span class="w-4 shrink-0"></span>
                    {/if}
                    <button
                        type="button"
                        class="move-destination"
                        disabled={moveTarget?.parent === f.id}
                        data-testid={`move-dest-${f.id}`}
                        onclick={() => void pickMoveDestination(f.id)}
                    >
                        {f.name}/
                    </button>
                </div>
                {#if moveExpanded.has(f.id) && folderChildren.get(f.id)?.length}
                    {@render moveNode(folderChildren.get(f.id)!, depth + 1)}
                {/if}
            {/each}
        {/snippet}
        <!-- The backdrop click is a pointer shortcut for the Cancel button and Escape. -->
        <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_noninteractive_element_interactions -->
        <dialog
            class="move-dialog"
            use:showMoveDialog
            aria-labelledby="move-title"
            onclose={() => (moveTarget = null)}
            onclick={(event) => {
                if (event.target === event.currentTarget) event.currentTarget.close()
            }}
            data-testid="move-dialog"
        >
            <div class="move-panel">
                <h2 id="move-title">Move “{moveTarget.name}” to…</h2>
                <div class="move-list">
                    <button
                        type="button"
                        class="move-destination"
                        disabled={!moveTarget.parent}
                        data-testid="move-dest-root"
                        onclick={() => void pickMoveDestination('')}
                    >My files</button>
                    {@render moveNode(folderChildren.get('') ?? [], 1)}
                </div>
                <form method="dialog" class="move-footer">
                    <!-- svelte-ignore a11y_autofocus -->
                    <button type="submit" class="wf-cta" autofocus>Cancel</button>
                </form>
            </div>
        </dialog>
    {/if}
</div>

<style>
    .library-shell {
        width: 100%;
        min-height: 100vh;
        max-width: 80rem;
        margin-inline: auto;
        padding: 1rem;
    }

    .account-label {
        max-width: 22rem;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: var(--gray-9);
        font-size: 0.8125rem;
    }

    .library-main {
        padding-bottom: 4rem;
    }

    .library-feedback {
        margin-top: 1rem;
        font-size: 0.8125rem;
    }

    .library-heading {
        margin-top: clamp(2rem, 5vw, 4rem);
        margin-bottom: 1.25rem;
    }

    h1 {
        margin: 0;
        color: var(--gray-f);
        font-size: clamp(1.625rem, 3vw, 2.25rem);
        font-weight: 500;
        line-height: 1.2;
        overflow-wrap: anywhere;
    }

    .breadcrumb {
        display: flex;
        align-items: baseline;
        flex-wrap: wrap;
        gap: 0.5rem;
        margin-bottom: 0.5rem;
        color: var(--gray-8);
        font-size: 0.8125rem;
    }

    .breadcrumb button {
        max-width: 100%;
        cursor: pointer;
        text-align: left;
        overflow-wrap: anywhere;
    }

    .breadcrumb .drop-active {
        color: var(--blue);
    }

    .library-toolbar {
        display: flex;
        justify-content: space-between;
        align-items: center;
        flex-wrap: wrap;
        gap: 0.75rem 1.5rem;
        padding-bottom: 1rem;
        border-bottom: 1px solid var(--gray-2);
        font-size: 0.8125rem;
    }

    .library-create,
    .library-sort {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 0.5rem;
        min-width: 0;
    }

    .library-sort {
        color: var(--gray-a);
    }

    .create-error {
        flex-basis: 100%;
        color: var(--red);
    }

    .library-input {
        min-width: 0;
        min-height: 2.25rem;
        border: 1px solid var(--gray-4);
        padding: 0.375rem 0.625rem;
        color: var(--gray-e);
        background: var(--gray-1);
        color-scheme: dark;
    }

    input.library-input {
        width: min(100%, 18rem);
    }

    select.library-input {
        cursor: pointer;
    }

    .library-control {
        min-height: 2.25rem;
        padding: 0.375rem 0.625rem;
    }

    .library-primary {
        border-color: var(--gray-6);
        background: var(--gray-2);
    }

    .library-primary:hover {
        border-color: var(--gray-9);
    }

    button:disabled {
        opacity: 0.55;
        cursor: default;
    }

    .library-section {
        margin-top: 1.5rem;
    }

    .section-heading {
        display: flex;
        align-items: baseline;
        gap: 0.75rem;
        color: var(--gray-9);
        font-size: 0.75rem;
    }

    .section-title {
        margin: 0 0 0.75rem;
        color: var(--gray-c);
        font-size: 0.875rem;
        font-weight: 500;
    }

    .folder-list,
    .notebook-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(min(100%, 12rem), 1fr));
        gap: 0.625rem 1rem;
    }

    .folder {
        display: flex;
        align-items: baseline;
        min-width: 0;
        gap: 0.75rem;
        padding: 0.625rem 0.75rem;
        border: 1px solid var(--gray-3);
        background: var(--gray-1);
        cursor: pointer;
        text-align: left;
    }

    .folder:hover {
        border-color: var(--gray-6);
    }

    .folder.drop-active {
        border-color: var(--blue);
    }

    .folder-mark {
        flex: none;
        align-self: center;
        color: var(--gray-9);
    }

    .folder-name,
    .notebook-name {
        overflow: hidden;
        color: var(--gray-e);
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: 0.875rem;
    }

    .folder-count {
        margin-left: auto;
        color: var(--gray-9);
        font-size: 0.75rem;
    }

    .notebook-grid {
        row-gap: 1.75rem;
    }

    .notebook {
        min-width: 0;
    }

    .notebook-link {
        display: block;
    }

    .notebook-cover {
        position: relative;
        aspect-ratio: 3 / 4;
        overflow: hidden;
        border: 1px solid var(--gray-3);
        background: var(--gray-1);
        transition: border-color 120ms ease;
    }

    .cover-placeholder {
        position: absolute;
        inset: 0;
        display: grid;
        place-items: center;
        color: var(--gray-8);
    }

    .notebook-link:hover .notebook-cover,
    .notebook-link:focus-visible .notebook-cover {
        border-color: var(--gray-a);
    }

    .notebook-name {
        display: block;
        margin-top: 0.625rem;
    }

    .notebook-link:hover .notebook-name {
        color: var(--blue);
    }

    .notebook-details {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 0.375rem;
    }

    .notebook-meta {
        display: flex;
        flex-wrap: wrap;
        gap: 0.125rem 0.5rem;
        padding-top: 0.25rem;
        color: var(--gray-9);
        font-size: 0.75rem;
    }

    .file-kind {
        color: var(--gray-c);
        text-transform: uppercase;
    }

    .notebook-options {
        position: relative;
        flex: none;
    }

    .notebook-options-trigger {
        display: grid;
        min-width: 2rem;
        min-height: 2rem;
        place-items: center;
        color: var(--gray-b);
        cursor: pointer;
    }

    .notebook-options-trigger:hover,
    .notebook-options-trigger[aria-expanded='true'] {
        color: var(--gray-f);
        background: var(--gray-2);
    }

    .notebook-options-list {
        position: absolute;
        z-index: 2;
        inset-inline-end: 0;
        min-width: min(9rem, calc(50vw - 1rem));
        padding: 0.25rem;
        border: 1px solid var(--gray-4);
        background: var(--gray-1);
        box-shadow: 0 0.5rem 1.5rem rgb(0 0 0 / 40%);
    }

    .notebook-options-list button {
        display: block;
        min-height: 2.25rem;
        width: 100%;
        padding: 0.375rem 0.5rem;
        color: var(--gray-e);
        font-size: 0.75rem;
        text-align: left;
        cursor: pointer;
    }

    .notebook-options-list button:hover,
    .notebook-options-list button:focus-visible {
        background: var(--gray-3);
    }

    .notebook-pending {
        display: grid;
        place-items: center;
        padding: 0.75rem;
        color: var(--gray-9);
        font-size: 0.75rem;
        text-align: center;
    }

    .library-state {
        display: grid;
        justify-items: start;
        gap: 1rem;
        max-width: 36rem;
        margin-top: clamp(2rem, 8vw, 6rem);
        border: 1px solid var(--gray-3);
        padding: clamp(1rem, 4vw, 2rem);
        background: var(--gray-1);
    }

    .library-state h1 {
        font-size: clamp(1.25rem, 3vw, 1.75rem);
    }

    .library-state h1 + p {
        margin-top: 0.75rem;
    }

    .state-detail,
    .folder-empty {
        color: var(--gray-a);
        font-size: 0.875rem;
        line-height: 1.6;
    }

    .state-actions {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 0.5rem 1rem;
    }

    .folder-empty {
        margin-top: 1.5rem;
    }

    .move-dialog {
        width: min(calc(100% - 2rem), 28rem);
        max-width: none;
        margin: auto;
        border: 1px solid var(--gray-4);
        color: var(--gray-e);
        background: var(--gray-1);
    }

    .move-dialog::backdrop {
        background: rgb(0 0 0 / 70%);
    }

    .move-panel {
        display: flex;
        max-height: min(70vh, 30rem);
        flex-direction: column;
        font-size: 0.875rem;
    }

    .move-panel h2 {
        padding: 1rem;
        border-bottom: 1px solid var(--gray-3);
        font-weight: 500;
        overflow-wrap: anywhere;
    }

    .move-list {
        overflow: auto;
        padding: 0.5rem 1rem;
    }

    .move-destination {
        min-width: 0;
        width: 100%;
        padding: 0.5rem;
        text-align: left;
        overflow-wrap: anywhere;
    }

    .move-expand {
        width: 1rem;
        flex: none;
        color: var(--gray-a);
    }

    .move-destination:not(:disabled):hover,
    .move-expand:hover {
        background: var(--gray-3);
        cursor: pointer;
    }

    .move-footer {
        display: flex;
        justify-content: flex-end;
        padding: 0.75rem 1rem;
        border-top: 1px solid var(--gray-3);
    }

    :is(a, button, input, select):focus-visible {
        outline: 1px solid var(--blue);
        outline-offset: 3px;
    }

    @media (max-width: 640px) {
        .account-label {
            display: none;
        }

        .folder-list,
        .notebook-grid {
            grid-template-columns: repeat(2, minmax(0, 1fr));
            column-gap: 0.75rem;
        }
    }
</style>
