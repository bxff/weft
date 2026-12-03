<script lang="ts">
    import { onMount, tick } from 'svelte'
    import ChevronRightIcon from '@lucide/svelte/icons/chevron-right'
    import EllipsisIcon from '@lucide/svelte/icons/ellipsis'
    import NotebookIcon from '@lucide/svelte/icons/notebook'
    import FileTextIcon from '@lucide/svelte/icons/file-text'
    import UploadIcon from '@lucide/svelte/icons/upload'
    import BookOpenIcon from '@lucide/svelte/icons/book-open'
    import { navigating, page } from '$app/state'
    import { afterNavigate, beforeNavigate, replaceState } from '$app/navigation'
    import { transport, cachedDocuments, scopedDocuments, LibrarySelectionChanged } from '$lib/transport'
    import { clerkPublishableKey, connection, watchRelayChange } from '$lib/settings'
    import { readCachedDocumentList } from '$lib/library-cache'
    import { rememberLibraryEntry } from '$lib/notebook-frame'
    import { loadNotebookEditor } from '$lib/loadNotebookEditor'
    import { clerkEnabled, signIn, signOut, ensureClerk, isKnownSignedOut, libraryViewScope, libraryUserLabel } from '$lib/auth'
    import { EngineFailure, type DocumentInfo } from '@weft/sync-engine'
    import DuplicateRecovery from '$lib/components/DuplicateRecovery.svelte'
    import '$lib/components/library-dialog.css'
    import AuthImg from '$lib/components/AuthImg.svelte'
    import { clearAssetMisses, clearThumbnailMiss } from '$lib/authedAsset'
    import PdfRevision from '$lib/components/PdfRevision.svelte'
    import { importName, importSession } from '$lib/document-import'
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
    let showAllFolders = $state(false)
    const mobileFolderLimit = 4
    let libraryTitle = $state<HTMLHeadingElement>()
    beforeNavigate(({ to }) => {
        rememberLibraryEntry()
        const target = to?.params
        if (to?.route.id !== '/app/[doc]/[page]' || !target?.doc || !target.page ||
            !viewScope || viewScope !== libraryViewScope()) return
        const link = document.getElementById('cover-' + target.doc)
        const image = link?.dataset.coverPage === target.page ? link.querySelector('img') : null
        const cover = image?.complete && image.naturalWidth && image.naturalHeight && image.currentSrc.startsWith('blob:')
            ? { url: image.currentSrc, aspect: image.naturalWidth / image.naturalHeight } : undefined
        rememberLibraryEntry({ doc: target.doc, page: target.page, scope: viewScope, cover })
    })

    let returnCover = $state<{ doc: string, scope: string } | null>(null)
    afterNavigate(({ from }) => {
        const scope = libraryViewScope()
        const doc = from?.route.id === '/app/[doc]/[page]' ? from.params?.doc : null
        returnCover = doc && scope ? { doc, scope } : null
    })

    // Resume at the notebook that just closed, including after the library list loads.
    $effect(() => {
        if (!returnCover || returnCover.scope !== viewScope ||
            !notebooks.some(doc => doc.id === returnCover?.doc)) return
        const link = document.getElementById('cover-' + returnCover.doc)
        if (!link) return
        const frame = requestAnimationFrame(() => {
            if (document.activeElement === document.body && link.isConnected) {
                link.focus({ preventScroll: true })
                link.scrollIntoView({ block: 'nearest', inline: 'nearest' })
            }
            returnCover = null
        })
        return () => cancelAnimationFrame(frame)
    })

    const setFolder = (id: string, focusTitle = false) => {
        returnCover = null
        revision = null
        currentFolder = id
        showAllFolders = false
        optionsTrigger = null
        const url = new URL(page.url)
        if (id) url.searchParams.set('folder', id)
        else url.searchParams.delete('folder')
        replaceState(url, {})
        if (focusTitle) void tick().then(() => libraryTitle?.focus())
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
            revision = null
            savedRevision = null
            upload?.abort()
            upload = null
            importBusy = null
            importErrors = []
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
            upload?.abort()
            relayWatcher.abort()
            cancelAnimationFrame(accountFrame)
            docs = []
            viewScope = null
            userLabel = null
            location.reload()
        }
        leaving = () => {
            upload?.abort()
            relayWatcher.abort()
        }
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
            upload?.abort()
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

    function highlightDrop(event: DragEvent, parent: string) {
        if (!dragId) return
        event.preventDefault()
        dropTarget = parent
    }

    function dropNotebook(event: DragEvent, parent: string) {
        if (!dragId) return
        event.preventDefault()
        void moveDoc(dragId, parent)
        dragId = null
        dropTarget = null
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
    let fileDragDepth = $state(0)
    let fileTarget = $state<string | null>(null)
    let revision = $state<{ original: DocumentInfo; file: File } | null>(null)
    let savedRevision = $state<{ source: string; id: string; name: string } | null>(null)
    let importBusy = $state<string | null>(null)
    let importErrors = $state<string[]>([])
    let upload: ReturnType<typeof importSession> | null = null
    const isFileDrag = (e: DragEvent) =>
        !dragId && !!e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')
    function startRevision(original: DocumentInfo, files: File[]) {
        if (upload || revision || !viewScope) return
        if (files.length !== 1 || !/\.pdf$/i.test(files[0].name)) {
            importErrors = ['Choose one revised PDF to compare with ' + original.name + '.']
            return
        }
        importErrors = []
        savedRevision = null
        revision = { original, file: files[0] }
    }
    async function finishRevisionSave(source: string, id: string, name: string) {
        const scope = viewScope
        const folder = currentFolder
        const card = document.getElementById('cover-' + source)?.parentElement
        const focusBelongsToReview = () => document.activeElement === document.body || card?.contains(document.activeElement)
        const focusHandoff = new AbortController()
        const cancelHandoff = () => focusHandoff.abort()
        const { signal } = focusHandoff
        if (!card || !focusBelongsToReview() || !document.hasFocus()) cancelHandoff()
        window.addEventListener('pointerdown', cancelHandoff, { signal })
        window.addEventListener('keydown', cancelHandoff, { signal })
        window.addEventListener('focusin', () => {
            if (!focusBelongsToReview()) cancelHandoff()
        }, { signal })

        savedRevision = { source, id, name }
        revision = null
        try {
            await loadDocuments(transport(), true)
            await tick()
            if (!signal.aborted && document.hasFocus() && focusBelongsToReview() &&
                scope === viewScope && scope === libraryViewScope() && folder === currentFolder &&
                savedRevision?.id === id) {
                document.getElementById('revision-receipt-' + id)?.focus()
            }
        } finally {
            cancelHandoff()
        }
    }

    async function importFiles(files: File[]) {
        if (!viewScope || upload || revision || !files.length) return
        const session = importSession(viewScope)
        const parent = currentFolder
        upload = session
        importErrors = []
        try {
            for (const file of files) {
                if (!session.current()) break
                const format = /\.(rm|pdf)$/i.exec(file.name)?.[1].toLowerCase()
                if (!format) {
                    importErrors.push(file.name + ' was skipped. Choose an .rm or .pdf file.')
                    continue
                }
                importBusy = file.name
                try {
                    const q = new URLSearchParams({ name: importName(file), format, parent })
                    if (crypto.randomUUID) q.set('requestId', crypto.randomUUID())
                    await session.request('/api/documents/import?' + q, { method: 'POST', body: file })
                } catch (error) {
                    if (session.current()) importErrors.push(file.name + ': ' + (error instanceof Error ? error.message : 'Import failed.'))
                }
            }
            if (session.current()) await loadDocuments(transport(), true)
        } finally {
            if (upload === session) {
                upload = null
                importBusy = null
            }
        }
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
    $effect(() => {
        // A remote move or deletion can remove the card while its review is open.
        if (revision && !notebooks.some(doc => doc.id === revision?.original.id && doc.pages.length)) revision = null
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

{#snippet folderButton(folder: DocumentInfo)}
    <button
        type="button"
        class="folder"
        class:drop-active={dropTarget === folder.id}
        onclick={(event) => setFolder(folder.id, event.detail === 0)}
        ondragover={(event) => highlightDrop(event, folder.id)}
        ondragleave={() => (dropTarget = null)}
        ondrop={(event) => dropNotebook(event, folder.id)}
    >
        <span class="folder-mark" aria-hidden="true">/</span>
        <span class="folder-name" title={folder.name}>{folder.name}</span>
        <span class="folder-count">{docCount(folder.id)}<span class="sr-only"> items</span></span>
    </button>
{/snippet}

{#snippet coverPlaceholder(kind: DocumentInfo['type'])}
    <div class="cover-placeholder" data-kind={kind} aria-hidden="true">
        {#if kind === 'notebook'}
            <NotebookIcon size={25} strokeWidth={1.4} />
        {:else if kind === 'epub'}
            <BookOpenIcon size={25} strokeWidth={1.4} />
        {:else}
            <FileTextIcon size={25} strokeWidth={1.4} />
        {/if}
    </div>
{/snippet}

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
        if (viewScope && isFileDrag(e)) {
            fileDragDepth = Math.max(0, fileDragDepth - 1)
            if (!fileDragDepth) fileTarget = null
        }
    }}
    ondrop={(e) => {
        if (!viewScope || !isFileDrag(e)) return
        e.preventDefault()
        fileDragDepth = 0
        fileTarget = null
        const files = Array.from(e.dataTransfer?.files ?? [])
        if (files.length) void importFiles(files)
    }}
>
    {#if fileDragDepth > 0 && !revision && !importBusy}
        <div class="pointer-events-none fixed inset-x-0 bottom-4 z-[400] flex justify-center">
            <div class="import-callout border px-8 py-6 text-[15px]">
                {fileTarget ? 'Drop to revise this PDF' : breadcrumb.length ? `Drop to import into ${breadcrumb[breadcrumb.length - 1].name}` : 'Drop to import'}
            </div>
        </div>
    {/if}
    <header class="wf-topbar">
        <a href="/" class="wf-wordmark select-none">weft</a>
        <nav class="wf-topnav" aria-label="Account">
            {#if userLabel}
                <span class="account-label" title={userLabel}>{userLabel}</span>
                <span class="account-divider" aria-hidden="true">|</span>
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

    {#snippet importPicker()}
        <label class="library-action library-import" title="Import files">
            <UploadIcon size={17} aria-hidden="true" />
            <span class="library-import-label">Import files</span>
            <span class="library-import-short">Import</span>
            <input class="sr-only" type="file" accept=".rm,.pdf" aria-label="Import files" multiple disabled={!!importBusy || !!revision}
                onchange={e => { const input = e.currentTarget; void importFiles(Array.from(input.files ?? [])); input.value = '' }} />
        </label>
    {/snippet}

    {#if viewScope && (importBusy || importErrors.length)}
        <div class="library-feedback" aria-live="polite">
            {#if importBusy}<p class="setup-feedback">Importing {importBusy}…</p>{/if}
            {#each importErrors as err}
                <p style="color: var(--paper-danger)">{err}</p>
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
                <button type="button" onclick={() => void signIn()} class="wf-cta library-control library-primary">Go to sign in</button>
            </section>
        {:else if error && docs.length === 0}
            <section class="library-state">
                <h1>Couldn’t load your notebooks.</h1>
                <button type="button" onclick={() => checkAgain()} class="wf-cta library-control">Retry</button>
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
                            <a href="/settings" class="wf-cta library-control">Sync settings</a>
                        {:else}
                            <a href="/install" class="wf-cta library-control library-primary">Setup instructions</a>
                        {/if}
                        <button type="button" onclick={() => checkAgain()} class="wf-link cursor-pointer">Check again</button>
                    </div>
                {/if}
                {@render importPicker()}
            </section>
        {:else if viewScope}
            {#if setupFlow}
                <div class="setup-feedback flex flex-wrap items-baseline justify-between gap-2 pt-4 text-sm">
                    <p>Notebook names can appear before their pages and files finish uploading.</p>
                    <button onclick={finishSetupView} class="wf-link cursor-pointer">Dismiss</button>
                </div>
            {/if}
            <div class="library-heading">
                <div class="library-location">
                    {#if breadcrumb.length}
                        <nav class="breadcrumb" aria-label="Folder path">
                            <button
                                type="button"
                                class="wf-nav"
                                class:drop-active={dropTarget === '' && !!dragId}
                                onclick={(event) => setFolder('', event.detail === 0)}
                                ondragover={(event) => highlightDrop(event, '')}
                                ondragleave={() => (dropTarget = null)}
                                ondrop={(event) => dropNotebook(event, '')}
                            >Library</button>
                            {#each breadcrumb.slice(0, -1) as crumb (crumb.id)}
                                <ChevronRightIcon size={13} aria-hidden="true" />
                                <button
                                    type="button"
                                    class="wf-nav"
                                    class:drop-active={dropTarget === crumb.id}
                                    onclick={(event) => setFolder(crumb.id, event.detail === 0)}
                                    ondragover={(event) => highlightDrop(event, crumb.id)}
                                    ondragleave={() => (dropTarget = null)}
                                    ondrop={(event) => dropNotebook(event, crumb.id)}
                                >{crumb.name}</button>
                            {/each}
                        </nav>
                    {/if}
                    <h1 bind:this={libraryTitle} tabindex="-1">{breadcrumb.at(-1)?.name ?? 'Library'}</h1>
                </div>
                <div class="library-tools">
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
                            <button type="submit" class="wf-cta library-control library-primary" disabled={creatingBusy}>{creatingBusy ? 'Creating…' : 'Create'}</button>
                            <button type="button" class="wf-nav cursor-pointer" disabled={creatingBusy} onclick={closeCreate}>Cancel</button>
                            {#if createError}<p class="create-error" role="alert">{createError}</p>{/if}
                        </form>
                    {:else}
                        <div class="library-create">
                            <button type="button" bind:this={createNotebookButton} class="library-action primary" onclick={() => startCreate('notebook')}>New notebook</button>
                            <button type="button" bind:this={createFolderButton} class="library-action" onclick={() => startCreate('folder')}>New folder</button>
                        </div>
                    {/if}
                    <div class="library-list-tools">
                        {#if !creating}{@render importPicker()}{/if}
                        <label class="library-sort">
                            <span class="sort-caption">Sort<span class="sr-only"> documents</span></span>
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
                        <span class="document-count">{notebooks.length} {notebooks.length === 1 ? 'document' : 'documents'}</span>
                    </div>
                </div>
            </div>

            {#if folders.length}
                <nav class="folder-strip" aria-label="Folders">
                    {#each folders.slice(0, mobileFolderLimit) as folder (folder.id)}
                        {@render folderButton(folder)}
                    {/each}
                    {#if folders.length > mobileFolderLimit}
                        <button
                            class="folder-disclosure"
                            type="button"
                            aria-expanded={showAllFolders}
                            aria-controls="more-folders"
                            onclick={() => (showAllFolders = !showAllFolders)}
                        >
                            {showAllFolders ? 'Show fewer folders' : `Show ${folders.length - mobileFolderLimit} more folders`}
                        </button>
                        <div class="additional-folders" id="more-folders" class:expanded={showAllFolders}>
                            {#each folders.slice(mobileFolderLimit) as folder (folder.id)}
                                {@render folderButton(folder)}
                            {/each}
                        </div>
                    {/if}
                </nav>
            {/if}

            <div class="library-content">
                {#if notebooks.length}
                    <section class="document-section" aria-labelledby="library-documents">
                        <h2 id="library-documents" class="sr-only">Documents</h2>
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
                                    <!-- svelte-ignore a11y_no_static_element_interactions -->
                                    <div
                                        class="notebook"
                                        class:file-drop-active={fileTarget === doc.id}
                                        ondragover={(event) => {
                                            if (!isFileDrag(event)) return
                                            fileTarget = !revision && !importBusy && doc.type === 'pdf' ? doc.id : null
                                            event.preventDefault()
                                        }}
                                        ondragleave={(event) => {
                                            if (fileTarget === doc.id &&
                                                !event.currentTarget.contains(event.relatedTarget as Node | null)) fileTarget = null
                                        }}
                                        ondrop={(event) => {
                                            if (!isFileDrag(event) || doc.type !== 'pdf') return
                                            const files = Array.from(event.dataTransfer?.files ?? [])
                                            if (!files.some(file => /\.pdf$/i.test(file.name))) return
                                            event.preventDefault()
                                            event.stopPropagation()
                                            fileTarget = null
                                            fileDragDepth = 0
                                            startRevision(doc, files)
                                        }}
                                    >
                                        <a
                                            class="notebook-link"
                                            id={'cover-' + doc.id}
                                            data-cover-page={coverPageId}
                                            aria-label={doc.name}
                                            aria-describedby={`metadata-${doc.id}`}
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
                                                {@render coverPlaceholder(doc.type)}
                                                {#key `${viewScope}/${coverPageId}`}
                                                    <AuthImg
                                                        paths={thumbPaths}
                                                        refreshKey={thumbnailRefresh}
                                                        paused={openingNotebook}
                                                        beforeRevalidate={beforeCoverRevalidate}
                                                        {watchThumbnail}
                                                        alt=""
                                                        class="library-cover-image"
                                                    />
                                                {/key}
                                                {#if doc.type !== 'notebook'}<span class="file-kind">{doc.type}</span>{/if}
                                            </div>
                                            <div class="notebook-caption">
                                                <span class="notebook-name" title={doc.name}>{doc.name}</span>
                                                <div class="notebook-meta" id={`metadata-${doc.id}`}>
                                                    {#if doc.type !== 'notebook'}<span class="sr-only">{doc.type.toUpperCase()}</span>{/if}
                                                    <span>{doc.pages.length} {doc.pages.length === 1 ? 'page' : 'pages'}</span>
                                                    {#if caption}<span>{caption}</span>{/if}
                                                </div>
                                            </div>
                                        </a>
                                        {#if doc.type === 'pdf' && !revision && !importBusy}
                                            <input
                                                class="hidden"
                                                id={`revision-file-${doc.id}`}
                                                type="file"
                                                accept=".pdf"
                                                aria-label={`Choose revised PDF for ${doc.name}`}
                                                onchange={(event) => {
                                                    const input = event.currentTarget
                                                    if (input.files?.length) startRevision(doc, Array.from(input.files))
                                                    input.value = ''
                                                }}
                                            />
                                        {/if}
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
                                                    {#if doc.type === 'pdf' && !revision && !importBusy}
                                                        <button
                                                            type="button"
                                                            onclick={() => {
                                                                closeNotebookOptions()
                                                                document.getElementById(`revision-file-${doc.id}`)?.click()
                                                            }}
                                                            onkeydown={dismissOptionsOnEscape}
                                                        >Revise PDF…</button>
                                                    {/if}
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
                                        {#if revision?.original.id === doc.id}
                                            {#key revision}
                                                <PdfRevision
                                                    scope={viewScope}
                                                    original={revision.original}
                                                    file={revision.file}
                                                    close={() => {
                                                        revision = null
                                                        document.getElementById(`actions-${doc.id}`)?.focus()
                                                    }}
                                                    saved={(id, name) => void finishRevisionSave(doc.id, id, name)}
                                                />
                                            {/key}
                                        {/if}
                                        {#if savedRevision?.source === doc.id}
                                            {@const draft = docs.find(item => item.id === savedRevision?.id)}
                                            <p role="status" class="revision-receipt">
                                                {#if draft?.pages[0]}
                                                    <a class="wf-link underline" id={`revision-receipt-${draft.id}`} href={`/app/${encodeURIComponent(draft.id)}/${encodeURIComponent(draft.pages[0].id)}`}>Open {savedRevision.name} ↗</a>
                                                {:else}
                                                    Saved {savedRevision.name}
                                                {/if}
                                            </p>
                                        {/if}
                                    </div>
                                {:else}
                                    <div class="notebook">
                                        <div class="notebook-cover">
                                            {@render coverPlaceholder(doc.type)}
                                        </div>
                                        <div class="notebook-caption">
                                            <span class="notebook-name" title={doc.name}>{doc.name}</span>
                                            <div class="notebook-meta">No pages yet</div>
                                        </div>
                                    </div>
                                {/if}
                            {/each}
                        </div>
                    </section>
                {:else}
                    <p class="folder-empty">{folders.length ? 'No documents at this level.' : 'This folder is empty.'}</p>
                {/if}
            </div>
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
            class="library-dialog move-dialog"
            use:showMoveDialog
            aria-labelledby="move-title"
            onclose={() => (moveTarget = null)}
            onclick={(event) => {
                if (event.target === event.currentTarget) event.currentTarget.close()
            }}
            data-testid="move-dialog"
        >
            <div class="move-panel">
                <h2 id="move-title" class="library-dialog-title">Move “{moveTarget.name}” to…</h2>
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
                <form method="dialog" class="library-dialog-footer">
                    <!-- svelte-ignore a11y_autofocus -->
                    <button type="submit" class="library-dialog-button" autofocus>Cancel</button>
                </form>
            </div>
        </dialog>
    {/if}
</div>

<style>
    .library-shell {
        min-height: 100vh;
        color: var(--paper-ink);
        background: var(--paper-bg);
        color-scheme: light;
        font-family: var(--font-mono);
    }

    .library-shell > .wf-topbar,
    .library-main,
    .library-feedback {
        padding-inline: max(1rem, calc((100% - 78rem) / 2));
    }

    .library-shell > .wf-topbar {
        min-height: 4.5rem;
        border-bottom: 1px solid var(--paper-line);
    }

    .library-shell .wf-wordmark {
        color: var(--paper-ink);
        font-size: 1.625rem;
    }

    .library-shell .wf-nav {
        color: var(--paper-secondary);
    }

    .library-shell .wf-nav:hover {
        color: var(--paper-accent);
    }

    .library-shell .wf-topnav {
        gap: 1rem;
        font-size: 0.9375rem;
    }

    .account-label {
        max-width: min(22rem, 30vw);
        overflow: hidden;
        color: var(--paper-muted);
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .account-divider {
        color: var(--paper-strong-line);
    }

    .library-main {
        padding-bottom: 4rem;
    }

    .setup-feedback,
    .library-feedback,
    .library-sort,
    .document-count {
        color: var(--paper-muted);
    }

    .import-callout {
        max-width: calc(100% - 2rem);
        border-color: var(--paper-strong-line);
        border-radius: var(--radius);
        background: var(--paper-surface);
        overflow-wrap: anywhere;
        box-shadow: 0 6px 20px rgb(37 39 34 / 10%);
    }

    .library-import {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 0.375rem;
    }

    .library-import-short { display: none; }

    .library-import:focus-within {
        outline: 2px solid var(--paper-accent);
        outline-offset: 3px;
        border-radius: var(--radius);
    }

    .library-import:has(input:disabled) {
        opacity: 0.5;
        cursor: default;
    }

    .file-drop-active .notebook-cover {
        outline: 2px solid var(--paper-accent);
        outline-offset: 3px;
    }

    .revision-receipt {
        margin-top: 0.5rem;
        color: var(--paper-secondary);
        font-size: 0.75rem;
        overflow-wrap: anywhere;
    }

    .library-feedback {
        margin-top: 1rem;
        font-size: 0.8125rem;
    }

    .library-heading {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 0.5rem 1.25rem;
        padding-block: 1.5rem;
        border-bottom: 1px solid var(--paper-line);
    }

    h1 {
        margin: 0;
        font-size: clamp(1.375rem, 2.5vw, 1.75rem);
        font-weight: 700;
        line-height: 1.25;
        overflow-wrap: anywhere;
    }

    .breadcrumb {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 0.375rem;
        margin-bottom: 0.25rem;
        color: var(--paper-muted);
        font-size: 0.8125rem;
    }

    .breadcrumb button {
        max-width: 100%;
        min-height: 2rem;
        cursor: pointer;
        text-align: left;
        overflow-wrap: anywhere;
    }

    .breadcrumb .drop-active {
        color: var(--paper-accent);
    }

    .library-tools,
    .library-create,
    .library-list-tools,
    .library-sort {
        display: flex;
        align-items: center;
        gap: 0.5rem;
        min-width: 0;
        font-size: 0.8125rem;
    }

    .library-tools {
        flex-wrap: wrap;
        gap: 0.25rem 1rem;
    }

    .library-create {
        flex-wrap: wrap;
    }

    .library-list-tools {
        flex-wrap: wrap;
        gap: 0.25rem 1rem;
    }

    .library-action {
        min-height: 2.5rem;
        padding-inline: 0.25rem;
        color: var(--paper-secondary);
        white-space: nowrap;
        cursor: pointer;
    }

    .library-action.primary {
        border: 1px solid var(--paper-ink);
        border-radius: var(--radius);
        padding-inline: 0.75rem;
        background: var(--paper-ink);
        color: var(--paper-surface);
        font-weight: 600;
    }

    .library-action.primary:hover {
        border-color: var(--paper-secondary);
        background: var(--paper-secondary);
    }

    .library-action:not(.primary):hover {
        color: var(--paper-ink);
        text-decoration: underline;
        text-underline-offset: 0.25em;
    }

    .create-error {
        flex-basis: 100%;
        color: var(--paper-danger);
    }

    .library-input,
    .library-control {
        min-width: 0;
        min-height: 2.25rem;
        border: 1px solid var(--paper-strong-line);
        border-radius: var(--radius);
        padding: 0.375rem 0.625rem;
        color: var(--paper-ink);
        background: var(--paper-surface);
    }

    input.library-input {
        width: min(100%, 14rem);
    }

    input.library-input::placeholder {
        color: var(--paper-muted);
    }

    select.library-input {
        cursor: pointer;
    }

    .library-control {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        white-space: nowrap;
    }

    .library-control.library-primary {
        border-color: var(--paper-ink);
        background: var(--paper-ink);
        color: var(--paper-surface);
    }

    .library-control.library-primary:hover {
        border-color: var(--paper-secondary);
        background: var(--paper-secondary);
    }

    .library-control:not(.library-primary):hover {
        border-color: var(--paper-muted);
        background: var(--paper-muted-surface);
    }

    button:disabled {
        opacity: 0.55;
        cursor: default;
    }

    .folder-strip {
        display: flex;
        align-items: start;
        flex-wrap: wrap;
        gap: 0.625rem;
        padding-block: 1.125rem;
        border-bottom: 1px solid var(--paper-line);
    }

    .additional-folders {
        display: contents;
    }

    .folder {
        display: flex;
        align-items: center;
        gap: 0.625rem;
        max-width: 100%;
        min-height: 2.75rem;
        padding: 0.5rem 0.875rem;
        border: 1px solid var(--paper-line);
        border-radius: var(--radius);
        color: var(--paper-secondary);
        background: var(--paper-surface);
        font-size: 0.8125rem;
        text-align: left;
        cursor: pointer;
    }

    .folder:hover {
        border-color: var(--paper-strong-line);
        background: var(--paper-muted-surface);
        color: var(--paper-ink);
    }

    .folder.drop-active {
        border-color: var(--paper-accent);
        background: var(--paper-accent-surface);
    }

    .folder-mark {
        color: var(--paper-secondary);
    }

    .folder-name {
        overflow-wrap: anywhere;
    }

    .folder-count {
        color: var(--paper-muted);
        font-size: 0.75rem;
    }

    .folder-disclosure {
        display: none;
    }

    .library-content {
        margin-top: 2rem;
    }

    .notebook-grid {
        --cover-ratio: 0.75;
        display: grid;
        grid-template-columns: repeat(5, minmax(0, 1fr));
        gap: 2rem clamp(0.875rem, 2vw, 1.75rem);
    }

    .notebook {
        position: relative;
        container-type: inline-size;
        min-width: 0;
    }

    .notebook-link {
        display: block;
        border-radius: var(--radius);
    }

    .notebook-cover {
        position: relative;
        display: grid;
        aspect-ratio: var(--cover-ratio);
        place-items: center;
        overflow: hidden;
        border-radius: var(--radius);
        background: var(--paper-surface);
        box-shadow: 0 1px 2px rgb(37 39 34 / 6%), 0 4px 14px rgb(37 39 34 / 4%);
    }

    .notebook-cover::after {
        content: '';
        position: absolute;
        inset: 0;
        border: 1px solid var(--paper-line);
        border-radius: inherit;
        pointer-events: none;
    }

    .notebook-cover :global(.library-cover-image) {
        position: absolute;
        width: 100%;
        height: 100%;
        object-fit: contain;
        pointer-events: none;
    }

    .cover-placeholder {
        position: absolute;
        display: grid;
        inset: 0;
        place-items: center;
        color: var(--paper-muted);
        background: var(--paper-surface);
    }

    .notebook-cover:has(:global(.library-cover-image)) .cover-placeholder {
        visibility: hidden;
    }

    .file-kind {
        position: absolute;
        inset-block-start: 0.5rem;
        inset-inline-end: 0.5rem;
        border: 1px solid var(--paper-strong-line);
        border-radius: 2px;
        padding: 0.125rem 0.375rem;
        color: var(--paper-secondary);
        background: var(--paper-bg);
        font-size: 0.625rem;
        line-height: 1.25;
        text-transform: uppercase;
    }

    .notebook-caption {
        display: grid;
        align-content: start;
        gap: 0.125rem;
        padding: 0.5rem 2.5rem 0 0;
    }

    .notebook-name {
        display: -webkit-box;
        overflow: hidden;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 2;
        line-clamp: 2;
        overflow-wrap: anywhere;
        color: var(--paper-ink);
        font-size: 0.875rem;
        line-height: 1.35;
    }

    .notebook:not(:has(.notebook-options)) .notebook-caption {
        padding-inline-end: 0;
    }

    .notebook-link:hover .notebook-cover::after {
        border-color: var(--paper-accent);
    }

    .notebook-link:hover .notebook-name {
        text-decoration: underline;
        text-underline-offset: 0.2em;
    }

    .notebook-meta {
        display: flex;
        flex-wrap: wrap;
        gap: 0.125rem 0.625rem;
        color: var(--paper-muted);
        font-size: 0.75rem;
        line-height: 1.4;
    }

    .notebook-meta span {
        white-space: nowrap;
    }

    .notebook-options {
        position: absolute;
        inset-block-start: calc(100cqi / var(--cover-ratio));
        inset-inline-end: 0;
    }

    .notebook-options-trigger {
        display: grid;
        min-width: 2.5rem;
        min-height: 2.75rem;
        place-items: center;
        border-radius: var(--radius);
        color: var(--paper-muted);
        cursor: pointer;
    }

    .notebook-options-trigger:hover,
    .notebook-options-trigger[aria-expanded='true'] {
        color: var(--paper-ink);
        background: var(--paper-muted-surface);
    }

    .notebook-options-list {
        position: absolute;
        z-index: 2;
        inset-inline-end: 0;
        width: min(11rem, calc(50vw - 1.5rem));
        padding: 0.25rem;
        border: 1px solid var(--paper-strong-line);
        border-radius: var(--radius);
        background: var(--paper-surface);
        box-shadow: 0 6px 20px rgb(37 39 34 / 11%);
    }

    .notebook:has(.notebook-options-list) {
        z-index: 1;
    }

    .notebook-options-list button {
        display: block;
        min-height: 2.75rem;
        width: 100%;
        padding: 0.375rem 0.5rem;
        border-radius: var(--radius);
        color: var(--paper-ink);
        font-size: 0.8125rem;
        text-align: left;
        cursor: pointer;
    }

    .notebook-options-list button:hover,
    .notebook-options-list button:focus-visible {
        background: var(--paper-muted-surface);
    }

    .library-state {
        display: grid;
        justify-items: start;
        gap: 1rem;
        max-width: 36rem;
        margin-top: clamp(2rem, 8vw, 6rem);
        border: 1px solid var(--paper-line);
        border-radius: var(--radius);
        padding: clamp(1rem, 4vw, 2rem);
        background: var(--paper-surface);
    }

    .library-state h1 {
        font-size: clamp(1.25rem, 3vw, 1.75rem);
    }

    .library-state h1 + p {
        margin-top: 0.75rem;
    }

    .state-detail,
    .folder-empty {
        color: var(--paper-muted);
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
        margin: 0;
    }

    .move-dialog {
        width: min(calc(100% - 2rem), 28rem);
    }

    .move-panel {
        display: flex;
        max-height: min(70vh, 30rem);
        flex-direction: column;
    }

    .move-list {
        overflow: auto;
        padding: 0.5rem 1.25rem;
    }

    .move-destination {
        min-width: 0;
        width: 100%;
        min-height: 2.75rem;
        border-radius: 6px;
        padding: 0.5rem;
        text-align: left;
        overflow-wrap: anywhere;
    }

    .move-expand {
        width: 1rem;
        flex: none;
        color: var(--paper-muted);
    }

    .move-destination:not(:disabled):hover,
    .move-expand:hover {
        background: var(--paper-muted-surface);
        cursor: pointer;
    }


    :is(a, button, input, select):focus-visible {
        outline: 2px solid var(--paper-accent);
        outline-offset: 3px;
    }

    @media (max-width: 60rem) {
        .notebook-grid {
            grid-template-columns: repeat(4, minmax(0, 1fr));
        }
    }

    @media (max-width: 48rem) {
        .notebook-grid {
            grid-template-columns: repeat(3, minmax(0, 1fr));
        }
    }

    @media (max-width: 40rem) {
        .account-label,
        .account-divider {
            display: none;
        }

        .library-shell > .wf-topbar {
            min-height: 3.25rem;
        }

        .library-shell .wf-topnav .wf-nav {
            display: inline-flex;
            align-items: center;
            min-height: 2.75rem;
        }

        .library-heading {
            display: grid;
            grid-template-columns: minmax(0, 1fr) auto;
            gap: 0.25rem 0.5rem;
            padding-block: 0.375rem;
        }

        .library-tools {
            display: contents;
        }

        .library-create {
            justify-self: end;
        }

        .library-import {
            min-width: 2.75rem;
        }

        .library-import :global(svg),
        .library-import-label {
            display: none;
        }

        .library-import-short { display: inline; }

        .library-heading:has(form) .library-location,
        form.library-create {
            grid-column: 1 / -1;
            justify-self: start;
        }

        .library-list-tools {
            grid-column: 1 / -1;
            grid-row: 2;
            gap: 0.25rem 0.5rem;
        }

        .library-heading:has(form) .library-list-tools {
            grid-row: 3;
        }

        .document-count {
            margin-inline-start: auto;
        }

        .library-action,
        .library-input,
        .library-control,
        form.library-create .wf-nav {
            min-height: 2.75rem;
        }

        .folder-strip {
            display: grid;
            grid-template-columns: repeat(2, minmax(0, 1fr));
            padding-block: 0.5rem;
        }

        .folder {
            width: 100%;
        }

        .additional-folders:not(.expanded) {
            display: none;
        }

        .folder-disclosure {
            display: block;
            grid-column: 1 / -1;
            justify-self: start;
            min-height: 2.75rem;
            padding-inline: 0.25rem;
            color: var(--paper-secondary);
            font-size: 0.8125rem;
            cursor: pointer;
            text-decoration: underline;
            text-underline-offset: 0.25em;
        }

        .library-content {
            margin-top: 1rem;
        }

        .notebook-grid {
            grid-template-columns: repeat(2, minmax(0, 1fr));
        }

        .notebook-options-trigger {
            min-width: 2.75rem;
        }

        .notebook-caption {
            gap: 0.1875rem;
            padding-inline-end: 2.75rem;
        }
    }

    @media (max-width: 360px) {
        .library-heading {
            grid-template-columns: minmax(0, 1fr);
        }

        .library-create {
            justify-self: start;
        }

        form.library-create,
        input.library-input {
            width: 100%;
        }

        .library-list-tools {
            display: grid;
            grid-row: 3;
            grid-template-columns: auto minmax(0, 1fr) max-content;
            gap: 0.25rem;
        }

        .library-list-tools .library-sort {
            grid-column: 2;
        }

        .library-sort .library-input {
            width: 100%;
        }

        .document-count {
            grid-column: 3;
            font-size: 0.75rem;
        }

        .sort-caption {
            position: absolute;
            width: 1px;
            height: 1px;
            overflow: hidden;
            clip-path: inset(50%);
        }
    }
</style>
