<script lang="ts">
    import { onMount, tick } from 'svelte'
    import {
        ArrowDownUp, ArrowLeft, Check, ChevronDown, ChevronRight, Download, FilePenLine, FileText,
        FolderClosed, FolderInput, FolderPlus, Notebook, Pencil, Shapes, SquareCheck, SquarePen, Upload,
    } from '@lucide/svelte'
    import { DropdownMenu } from 'bits-ui'
    import { navigating, page } from '$app/state'
    import { replaceState } from '$app/navigation'
    import { transport, cachedDocuments, scopedDocuments, LibrarySelectionChanged } from '$lib/transport'
    import { apiBase, clerkPublishableKey, connection, watchRelayChange } from '$lib/settings'
    import { readCachedDocumentList } from '$lib/library-cache'
    import { loadNotebookEditor } from '$lib/loadNotebookEditor'
    import { clerkEnabled, signIn, signOut, ensureClerk, isKnownSignedOut, libraryViewScope, libraryUserLabel } from '$lib/auth'
    import { EngineFailure, type DocumentInfo } from '@weft/sync-engine'
    import DuplicateRecovery from '$lib/components/DuplicateRecovery.svelte'
    import AuthImg from '$lib/components/AuthImg.svelte'
    import { assetHeadersMatchSelection, authHeaders, clearAssetMisses, clearThumbnailMiss } from '$lib/authedAsset'
    import PdfRevision from '$lib/components/PdfRevision.svelte'
    import SiteHeader from '$lib/components/SiteHeader.svelte'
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
    const setFolder = (id: string) => {
        revision = null
        finishSelection()
        bulkFeedback = null
        currentFolder = id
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
    let pdfDownloads = $state<string[]>([])
    let pdfDownloadError = $state<{ id: string; message: string } | null>(null)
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
            closeCardDialog()
            finishSelection()
            bulkFeedback = null
            duplicateTarget = null
            pdfDownloadError = null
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
                closeCardDialog()
                finishSelection()
                bulkFeedback = null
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
            closeCardDialog()
            upload?.abort()
            relayWatcher.abort()
            cancelAnimationFrame(accountFrame)
            docs = []
            viewScope = null
            userLabel = null
            location.reload()
        }
        leaving = () => {
            closeCardDialog()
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
            renameSession?.abort()
            bulkMoveSession?.abort()
            upload?.abort()
            cancelFolderHold()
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
    let cardDialog: HTMLDialogElement | undefined = $state()
    let renameField: HTMLInputElement | undefined = $state()
    let cardAction = $state<
        { kind: 'rename' | 'move'; doc: DocumentInfo } | { kind: 'bulk-move'; ids: string[] } | null
    >(null)
    let selecting = $state(false)
    let selected = $state<string[]>([])
    let selectionTrigger: string | null = null
    let doneButton: HTMLButtonElement | undefined = $state()
    let bulkMoveButton: HTMLButtonElement | undefined = $state()
    let bulkMoveBusy = $state(false)
    let bulkMoveSession: ReturnType<typeof importSession> | undefined
    let bulkError = $state('')
    let bulkFeedback = $state<{ message: string; warning: boolean } | null>(null)
    const selectables = $derived(docs.filter(doc => doc.parent === currentFolder &&
        (doc.type === 'folder' || doc.pages.length > 0)))
    const visibleSelected = $derived(selectables.filter(doc => selected.includes(doc.id)))
    const allSelected = $derived(selectables.length > 0 && visibleSelected.length === selectables.length)

    function toggleItem(id: string) {
        selected = selected.includes(id) ? selected.filter(existing => existing !== id) : [...selected, id]
    }

    async function startSelection(initialId: string, trigger = `library-card-actions-${initialId}`) {
        if (!selectables.length || revision || importBusy || selecting) return
        selectionTrigger = trigger
        selected = [initialId]
        bulkFeedback = null
        selecting = true
        await tick()
        doneButton?.focus()
    }

    // Long press lets touch users select a folder without adding any permanent
    // touch target to the Library grid. Ignore holds that become scroll gestures.
    let folderHold: ReturnType<typeof setTimeout> | undefined
    let folderHoldStart: { x: number; y: number } | undefined
    let consumedHold: string | undefined
    function cancelFolderHold() {
        clearTimeout(folderHold)
        folderHoldStart = undefined
    }

    function startFolderHold(event: PointerEvent, id: string) {
        cancelFolderHold()
        consumedHold = undefined
        if (event.pointerType !== 'touch' || selecting || revision || importBusy) return
        folderHoldStart = { x: event.clientX, y: event.clientY }
        folderHold = setTimeout(() => {
            consumedHold = id
            void startSelection(id, `library-folder-${id}`)
        }, 500)
    }

    function checkFolderHold(event: PointerEvent) {
        if (folderHoldStart && Math.hypot(event.clientX - folderHoldStart.x, event.clientY - folderHoldStart.y) > 10) {
            cancelFolderHold()
        }
    }

    function clickFolder(id: string) {
        if (consumedHold === id) {
            consumedHold = undefined
            return
        }
        if (selecting) toggleItem(id)
        else setFolder(id)
    }

    function finishSelection() {
        selecting = false
        selected = []
        consumedHold = undefined
        cancelFolderHold()
    }

    async function exitSelection() {
        finishSelection()
        await tick()
        const trigger = selectionTrigger && document.getElementById(selectionTrigger)
        const fallback = document.getElementById('library-sort-trigger')
        if (trigger) trigger.focus()
        else fallback?.focus()
        selectionTrigger = null
    }

    function canMoveInto(parent: string, ids: readonly string[], library: DocumentInfo[]) {
        const byId = new Map(library.map(doc => [doc.id, doc]))
        const blocked = new Set(ids)
        let at = parent
        while (at) {
            if (blocked.has(at)) return false
            blocked.add(at)
            const folder = byId.get(at)
            if (folder?.type !== 'folder') return false
            at = folder.parent
        }
        return true
    }

    async function openBulkMove() {
        const scope = viewScope
        const ids = visibleSelected.map(doc => doc.id)
        if (!scope || !ids.length) return
        cardAction = { kind: 'bulk-move', ids }
        bulkError = ''
        moveFolder = folderPath(currentFolder).at(-1)?.id ?? ''
        await tick()
        if (cardAction?.kind !== 'bulk-move' || scope !== viewScope || scope !== libraryViewScope()) return
        cardDialog?.showModal()
        moveLocation?.focus()
    }

    async function submitBulkMove(parent: string) {
        const scope = viewScope
        const action = cardAction
        if (!scope || action?.kind !== 'bulk-move' || bulkMoveBusy) return
        const session = bulkMoveSession = importSession(scope)
        const sourceFolder = currentFolder
        bulkMoveBusy = true
        bulkError = ''
        let writeStarted = false
        try {
            // A fresh, same-account read is required. Do not move from an offline cache.
            const readList = async () => {
                const response = await session.request('/api/documents', { cache: 'no-store' })
                return (await response.json() as { documents: DocumentInfo[] }).documents
            }
            const fresh = await readList()
            if (!session.current()) return
            const items = fresh.filter(doc => action.ids.includes(doc.id) && doc.parent === sourceFolder)
            if (items.length !== action.ids.length) {
                bulkError = 'Some selected items are no longer in this folder. Close this dialog and select them again.'
                void loadDocuments(transport(), true)
                return
            }
            if (parent === sourceFolder || !canMoveInto(parent, action.ids, fresh)) {
                bulkError = 'Choose a different folder. The selected items cannot be moved here.'
                return
            }
            // One transaction at the relay. Claim only the parent fields; the
            // accompanying metadata comes from the fresh list, not the grid cache.
            const now = Date.now()
            writeStarted = true
            await session.request('/api/documents', {
                method: 'PUT', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ documents: items.map(doc => ({
                    ...doc, parent, lastModified: now, fieldStamps: { parent: now },
                })) }),
            })
            const verified = await readList()
            if (!session.current()) return
            const destination = parent ? verified.find(doc => doc.id === parent)?.name ?? 'the destination' : 'Library'
            const moved = verified.filter(doc => action.ids.includes(doc.id) && doc.parent === parent).length
            const wanted = action.ids.length
            docs = verified
            closeCardDialog()
            await exitSelection()
            if (viewScope !== scope || libraryViewScope() !== scope) return
            bulkFeedback = moved === wanted
                ? { message: `Moved ${moved} ${moved === 1 ? 'item' : 'items'} to ${destination}.`, warning: false }
                : { message: `Only ${moved} of ${wanted} items are in ${destination}. Check the Library before retrying.`, warning: true }
        } catch (cause) {
            if (!session.current()) return
            bulkError = writeStarted
                ? 'Could not confirm the move. Check the Library before retrying.'
                : cause instanceof Error ? cause.message : 'Could not load the current Library.'
            if (writeStarted) {
                // A lost response is not proof that the operation failed.
                closeCardDialog()
                await exitSelection()
                if (viewScope !== scope || libraryViewScope() !== scope) return
                bulkFeedback = { message: bulkError, warning: true }
                void loadDocuments(transport(), true)
            }
        } finally {
            session.abort()
            if (bulkMoveSession === session) {
                bulkMoveSession = undefined
                bulkMoveBusy = false
            }
        }
    }
    let renameValue = $state('')
    let renameError = $state('')
    let renameBusy = $state(false)
    let renameSession: ReturnType<typeof importSession> | undefined
    let moveFolder = $state('')
    let moveLocation: HTMLSpanElement | undefined = $state()
    const movingIds = $derived(cardAction?.kind === 'bulk-move' ? cardAction.ids :
        cardAction?.kind === 'move' ? [cardAction.doc.id] : [])
    const canUseMoveFolder = $derived(canMoveInto(moveFolder, movingIds, docs))
    const movePath = $derived([{ id: '', name: 'Library' }, ...folderPath(moveFolder)])
    const moveFolders = $derived(docs.filter(doc => doc.type === 'folder' && (
        doc.parent === moveFolder || (!moveFolder && !docs.some(parent => parent.id === doc.parent))
    )).sort((a, b) => a.name.localeCompare(b.name)))

    async function browseMoveFolder(id: string) {
        if (bulkMoveBusy || !canMoveInto(id, movingIds, docs)) return
        moveFolder = id
        await tick()
        moveLocation?.focus()
    }

    async function openCardDialog(kind: 'rename' | 'move', doc: DocumentInfo) {
        const scope = viewScope
        cardAction = { kind, doc }
        renameValue = doc.name
        renameError = ''
        moveFolder = folderPath(doc.parent).at(-1)?.id ?? ''
        await tick()
        if (!cardAction || scope !== viewScope || scope !== libraryViewScope()) return
        cardDialog?.showModal()
        if (kind === 'rename') {
            renameField?.focus()
            renameField?.select()
        } else moveLocation?.focus()
    }

    function closeCardDialog() {
        const action = cardAction
        renameSession?.abort()
        bulkMoveSession?.abort()
        cardDialog?.close()
        cardAction = null
        if (action?.kind === 'bulk-move') bulkMoveButton?.focus()
        else if (action) document.getElementById(`library-card-actions-${action.doc.id}`)?.focus()
    }

    async function renameDocument() {
        const scope = viewScope
        const action = cardAction
        const name = renameValue.trim()
        if (!scope || action?.kind !== 'rename' || renameBusy || !name || name === action.doc.name) return
        const session = renameSession = importSession(scope)
        renameBusy = true
        renameError = ''
        try {
            const response = await session.request(`/api/documents/${encodeURIComponent(action.doc.id)}`, {
                method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }),
            })
            await response.json()
            if (!session.current()) return
            docs = docs.map(doc => doc.id === action.doc.id ? { ...doc, name } : doc)
            closeCardDialog()
            void loadDocuments(transport(), true)
        } catch (cause) {
            if (session.current()) renameError = cause instanceof Error ? cause.message : 'Could not rename this file.'
        } finally {
            session.abort()
            renameSession = undefined
            renameBusy = false
        }
    }

    async function pickMoveDestination(parent: string) {
        const action = cardAction
        if (action?.kind !== 'move' || viewScope !== libraryViewScope() ||
            (parent && !docs.some(doc => doc.id === parent && doc.type === 'folder'))) return
        closeCardDialog()
        await moveDoc(action.doc.id, parent)
    }

    // New notebook / folder via an inline name field. The daemon materializes
    // the xochitl files on the tablet; refetch so the new item shows at once.
    let creating = $state<'notebook' | 'folder' | null>(null)
    let newName = $state('')
    let creatingBusy = $state(false)
    function startCreate(kind: 'notebook' | 'folder') {
        creating = kind
        newName = ''
    }
    async function submitCreate() {
        if (!creating || creatingBusy) return
        const kind = creating
        const name = newName.trim()
        creatingBusy = true
        try {
            const { apiBase } = await import('$lib/settings')
            const { authHeaders } = await import('$lib/authedAsset')
            const r = await fetch(`${apiBase()}/api/documents/new`, {
                method: 'POST',
                headers: { ...(await authHeaders()), 'content-type': 'application/json' },
                body: JSON.stringify({ name, kind, parent: currentFolder }),
            })
            if (r.ok) {
                creating = null
                newName = ''
                docs = await cachedDocuments(transport(), true).catch(() => docs)
            }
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
    async function downloadOriginalPdf(doc: DocumentInfo) {
        const scope = viewScope
        const relay = apiBase()
        const current = () => !signingOut && apiBase() === relay && viewScope === scope && libraryViewScope() === scope
        if (!scope || pdfDownloads.includes(doc.id) || !current()) return
        pdfDownloads = [...pdfDownloads, doc.id]
        pdfDownloadError = null
        try {
            const headers = await authHeaders(relay)
            if (!current() || !assetHeadersMatchSelection(headers, scope)) return
            const response = await fetch(`${relay}/api/documents/${encodeURIComponent(doc.id)}/file`, { headers })
            if (!current()) return
            if (response.status === 204 || response.status === 404) {
                pdfDownloadError = { id: doc.id, message: 'The original PDF hasn’t synced yet.' }
                return
            }
            if (!response.ok) throw new Error(`PDF download failed (${response.status})`)
            const file = await response.blob()
            if (!current()) return
            const url = URL.createObjectURL(file)
            const link = document.createElement('a')
            link.href = url
            link.download = /\.pdf$/i.test(doc.name) ? doc.name : `${doc.name}.pdf`
            link.click()
            setTimeout(() => URL.revokeObjectURL(url), 1000)
        } catch {
            if (current()) pdfDownloadError = { id: doc.id, message: 'Couldn’t download the PDF. Try again.' }
        } finally {
            pdfDownloads = pdfDownloads.filter(id => id !== doc.id)
        }
    }

    function startRevision(original: DocumentInfo, files: File[]) {
        if (original.availability) return
        if (upload || revision || !viewScope) return
        if (files.length !== 1 || !/\.pdf$/i.test(files[0].name)) {
            importErrors = ['Choose one revised PDF to compare with ' + original.name + '.']
            return
        }
        importErrors = []
        savedRevision = null
        revision = { original, file: files[0] }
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
    function folderPath(id: string) {
        const trail: { id: string; name: string }[] = []
        const visited = new Set<string>()
        let cursor = id
        while (cursor && !visited.has(cursor)) {
            const folder = docs.find((d) => d.type === 'folder' && d.id === cursor)
            if (!folder) break
            visited.add(cursor)
            trail.unshift({ id: folder.id, name: folder.name })
            cursor = folder.parent
        }
        return trail
    }
    const breadcrumb = $derived(folderPath(currentFolder))

    // The caption shows the sort value when it adds to the page count.
    function sortCaption(doc: DocumentInfo): string {
        switch (sortMode) {
            case 'lastOpened':
                return doc.lastOpened ? fmtDate(doc.lastOpened) : 'never opened'
            case 'created':
                return fmtDate(doc.createdTime)
            case 'name':
                return fmtDate(doc.lastModified)
            case 'pages':
                return ''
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

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
    class="wf-library min-h-screen"
    ondragenter={(e) => {
        if (!viewScope || selecting || !isFileDrag(e)) return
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
        if (!selecting && files.length) void importFiles(files)
    }}
>
    {#if fileDragDepth > 0 && !revision && !importBusy}
        <div class="pointer-events-none fixed inset-x-0 bottom-4 z-[400] flex justify-center">
            <div class="border px-8 py-6 text-[15px]" style="background: var(--gray-1); border-color: var(--blue); border-radius: var(--radius); color: var(--gray-f)">
                {fileTarget ? 'Drop to revise this PDF' : 'Drop to import'}
            </div>
        </div>
    {/if}
    <div class="mx-auto max-w-[1280px] p-4">
        <SiteHeader>
            {#snippet libraryAccount()}
                {#if userLabel}
                    <span class="wf-library-account-label hidden truncate sm:inline" title={userLabel}>{userLabel}</span>
                {/if}
                <a href="/settings" class="wf-nav">Settings</a>
                {#if viewScope && userLabel}
                    <button type="button" class="wf-nav cursor-pointer" onclick={leaveAccount}>Sign out</button>
                {:else if checkingAccount}
                    <span class="invisible wf-nav" aria-hidden="true">Sign out</span>
                {/if}
            {/snippet}
        </SiteHeader>
    </div>

    {#if viewScope}<StorageBanner />{/if}

    {#snippet creationControls()}
        {#if creating}
            <!-- svelte-ignore a11y_autofocus -->
            <input
                autofocus
                bind:value={newName}
                placeholder={creating === 'folder' ? 'Folder name' : 'Notebook name'}
                disabled={creatingBusy}
                onkeydown={(e) => {
                    if (e.key === 'Enter') void submitCreate()
                    else if (e.key === 'Escape') creating = null
                }}
                class="max-w-full border px-2.5 py-1.5 text-sm outline-none focus:border-[var(--blue)]"
                style="border-color: var(--gray-3); border-radius: var(--radius); background: var(--gray-0); color: var(--gray-b)"
            />
            <button class="wf-library-action wf-library-action--primary cursor-pointer" disabled={creatingBusy} onclick={() => void submitCreate()}>
                Create
            </button>
            <button class="wf-library-action cursor-pointer" onclick={() => (creating = null)}>Cancel</button>
        {:else}
            <div class="wf-library-tools" role="group" aria-label="Library tools">
                <button class="wf-library-tool" aria-label="New notebook" data-tooltip="New notebook" onclick={() => startCreate('notebook')}>
                    <SquarePen size={16} aria-hidden="true" />
                </button>
                <label class="wf-library-tool" data-tooltip="Import files">
                    <Upload size={16} aria-hidden="true" />
                    <input class="sr-only" type="file" accept=".rm,.pdf" multiple disabled={!!importBusy || !!revision} aria-label="Import files"
                        onchange={e => { const input = e.currentTarget; void importFiles(Array.from(input.files ?? [])); input.value = '' }} />
                </label>
                <button class="wf-library-tool" aria-label="New folder" data-tooltip="New folder" onclick={() => startCreate('folder')}>
                    <FolderPlus size={16} aria-hidden="true" />
                </button>
                <DropdownMenu.Root>
                    <DropdownMenu.Trigger class="wf-library-tool wf-library-tool--end" id="library-sort-trigger" data-testid="library-sort"
                        aria-label="Sort documents" data-tooltip="Sort documents">
                        <ArrowDownUp size={16} aria-hidden="true" />
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Portal>
                        <DropdownMenu.Content class="wf-library-card-menu" align="end" sideOffset={6}>
                            <DropdownMenu.RadioGroup value={sortMode} onValueChange={value => setSort(value as SortMode)}>
                                {#each Object.entries(SORT_LABELS) as [mode, label] (mode)}
                                    <DropdownMenu.RadioItem value={mode}>
                                        <span class="wf-library-sort-check" aria-hidden="true">
                                            {#if sortMode === mode}<Check size={14} />{/if}
                                        </span>
                                        {label}
                                    </DropdownMenu.RadioItem>
                                {/each}
                            </DropdownMenu.RadioGroup>
                        </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                </DropdownMenu.Root>
            </div>
        {/if}
    {/snippet}

    {#if viewScope && (importBusy || importErrors.length)}
        <div class="mx-auto max-w-[1280px] px-4 pt-4 text-[13px]">
            {#if importBusy}<p style="color: var(--gray-7)">Importing {importBusy}…</p>{/if}
            {#each importErrors as err}
                <p style="color: var(--red)">{err}</p>
            {/each}
        </div>
    {/if}

    <main class="mx-auto max-w-[1280px] px-4 pb-20">
        {#if !loaded}
            <p class="py-24 text-center text-gray-7" role="status">Loading notebooks…</p>
        {:else if unauthorized}
            <div class="mx-auto mt-24 max-w-sm border p-10 text-center" style="border-color: var(--gray-2); border-radius: var(--radius); background: var(--gray-1)">
                <h2 class="text-xl font-medium text-gray-f">Sign in to see your notebooks</h2>
                <button onclick={() => void signIn()} class="wf-cta mt-5">Go to sign in &rarr;</button>
            </div>
        {:else if error && docs.length === 0}
            <div class="mx-auto mt-24 max-w-md border p-10 text-center" style="border-color: var(--gray-2); border-radius: var(--radius); background: var(--gray-1)">
                <p class="text-gray-7">Couldn’t load your notebooks.</p>
                <button onclick={() => checkAgain()} class="wf-link mt-5 inline-block cursor-pointer">Retry</button>
            </div>
        {:else if viewScope}
            {#if setupFlow && docs.length}
                <div class="flex flex-wrap items-baseline justify-between gap-2 pt-4 text-sm text-gray-7">
                    <p>Notebook names can appear before their pages and files finish uploading.</p>
                    <button onclick={finishSetupView} class="wf-link cursor-pointer">Dismiss</button>
                </div>
            {/if}
            <div class="wf-library-toolbar">
                <div class="wf-library-heading">
                    {#if !breadcrumb.length}
                        <a href="/" class="wf-library-tool" aria-label="Back to Home" data-tooltip="Back to Home">
                            <ArrowLeft size={18} aria-hidden="true" />
                        </a>
                    {:else}
                        <nav aria-label="Folder path" class="wf-library-path">
                            <button
                                type="button"
                                class={breadcrumb.length === 1 ? 'wf-library-tool' : 'wf-library-ancestor'}
                                aria-label="Back to Library"
                                data-tooltip={breadcrumb.length === 1 ? 'Back to Library' : undefined}
                                style={dropTarget === '' && dragId ? 'color: var(--blue)' : ''}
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
                            >
                                {#if breadcrumb.length === 1}<ArrowLeft size={18} aria-hidden="true" />
                                {:else}Library{/if}
                            </button>
                            {#if breadcrumb.length > 1}
                                <ChevronRight size={17} strokeWidth={1.6} aria-hidden="true" />
                                {#each breadcrumb.slice(0, -1) as crumb (crumb.id)}
                                    <button type="button" class="wf-library-ancestor" title={crumb.name} onclick={() => setFolder(crumb.id)}>{crumb.name}</button>
                                    <ChevronRight size={17} strokeWidth={1.6} aria-hidden="true" />
                                {/each}
                            {/if}
                        </nav>
                    {/if}
                    <h1 class="wf-library-title">
                        {breadcrumb.at(-1)?.name ?? 'Library'}
                    </h1>
                </div>
                <div class="flex flex-wrap items-center gap-2 text-sm">
                    {@render creationControls()}
                </div>
            </div>

            {#if selecting}
                <div class="bulk-toolbar" role="group" aria-label="Selection tools">
                    <span role="status">{visibleSelected.length} selected</span>
                    <button type="button" class="bulk-action" onclick={() => selected = allSelected ? [] : selectables.map(doc => doc.id)}>
                        {allSelected ? 'Deselect all' : 'Select all'}
                    </button>
                    <button type="button" class="bulk-action bulk-primary" bind:this={bulkMoveButton}
                        disabled={!visibleSelected.length} onclick={() => void openBulkMove()}>
                        <FolderInput size={16} aria-hidden="true" /> Move
                    </button>
                    <button type="button" class="bulk-action" bind:this={doneButton} onclick={() => void exitSelection()}>Done</button>
                </div>
            {/if}

            {#if bulkFeedback}
                <p class="bulk-feedback" role={bulkFeedback.warning ? 'alert' : 'status'}>{bulkFeedback.message}</p>
            {/if}

            {#if docs.length === 0}
                <!-- A successful empty list is the setup state. -->
                <div class="mx-auto mt-24 max-w-md border p-10 text-center" style="border-color: var(--gray-2); border-radius: var(--radius); background: var(--gray-1)">
                    <div role="status">
                        <h2 class="text-2xl font-bold" style="color: var(--gray-f)">{setupMessages[setupState][0]}</h2>
                        <p class="mt-3 text-sm leading-relaxed text-gray-7">{setupMessages[setupState][1]}</p>
                    </div>
                    {#if setupState !== 'checking'}
                        <div class="mt-5 flex flex-wrap items-center justify-center gap-4">
                            {#if setupState === 'active' || setupState === 'contacted'}
                                <a href="/settings" class="wf-link">Sync settings</a>
                            {:else}
                                <a href="/install" class="wf-link">Setup instructions &rarr;</a>
                            {/if}
                            <button onclick={() => checkAgain()} class="wf-link cursor-pointer">Check again</button>
                        </div>
                    {/if}
                </div>
            {:else if !folders.length && !notebooks.length}
                <p class="py-12 text-sm text-gray-7">This folder is empty.</p>
            {/if}

            {#if folders.length}
                <div class="wf-library-grid wf-library-folders">
                    {#each folders as folder (folder.id)}
                        <div class="bulk-folder-wrap">
                            <button
                                class="wf-library-folder bulk-folder"
                                id={`library-folder-${folder.id}`}
                                title={folder.name}
                                data-drop-target={dropTarget === folder.id}
                                data-bulk-selected={selecting && selected.includes(folder.id)}
                                aria-pressed={selecting ? selected.includes(folder.id) : undefined}
                                onclick={() => clickFolder(folder.id)}
                                onpointerdown={event => startFolderHold(event, folder.id)}
                                onpointermove={checkFolderHold}
                                onpointerup={cancelFolderHold}
                                onpointercancel={cancelFolderHold}
                                oncontextmenu={event => {
                                    if (folderHoldStart || consumedHold === folder.id) event.preventDefault()
                                }}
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
                                <FolderClosed size={20} class="shrink-0" aria-hidden="true" />
                                <span class="wf-library-folder-name">{folder.name}</span>
                                {#if selecting}
                                    <span class="bulk-check bulk-folder-check" data-checked={selected.includes(folder.id)} aria-hidden="true">
                                        {#if selected.includes(folder.id)}<Check size={14} strokeWidth={2.5} />{/if}
                                    </span>
                                {/if}
                            </button>
                            {#if !selecting && !revision && !importBusy}
                                <button type="button" class="bulk-folder-entry" aria-label={`Select ${folder.name}`}
                                    onclick={() => void startSelection(folder.id, `library-folder-${folder.id}`)}>
                                    <SquareCheck size={17} aria-hidden="true" />
                                </button>
                            {/if}
                        </div>
                    {/each}
                </div>
            {/if}

            <div class="wf-library-grid">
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
                        {@const revisionInput = `revise-pdf-${doc.id}`}
                        {@const caption = sortCaption(doc)}
                        <!-- svelte-ignore a11y_no_static_element_interactions -->
                        <div class="wf-library-card" data-drop-target={fileTarget === doc.id}
                            data-bulk-selected={selecting && selected.includes(doc.id)}
                            ondragover={e => {
                                if (selecting || !isFileDrag(e)) return
                                fileTarget = !revision && !importBusy && !doc.availability && doc.type === 'pdf' ? doc.id : null
                                e.preventDefault()
                            }}
                            ondragleave={e => {
                                if (fileTarget === doc.id && !e.currentTarget.contains(e.relatedTarget as Node | null)) fileTarget = null
                            }}
                            ondrop={e => {
                                if (selecting || !isFileDrag(e) || doc.type !== 'pdf' || doc.availability) return
                                const files = Array.from(e.dataTransfer?.files ?? [])
                                if (!files.some(f => /\.pdf$/i.test(f.name))) return
                                e.preventDefault()
                                e.stopPropagation()
                                fileTarget = null
                                fileDragDepth = 0
                                startRevision(doc, files)
                            }}>
                        <a
                            class="wf-library-card-link block"
                            href={`/app/${doc.id}/${doc.lastOpenedPage && doc.pages.some((p) => p.id === doc.lastOpenedPage) ? doc.lastOpenedPage : doc.pages[0].id}`}
                            inert={selecting}
                            draggable={!selecting}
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
                            <div
                                class="wf-library-cover relative aspect-[3/4] overflow-hidden"
                            >
                                {#snippet coverFallback()}
                                    <div class="wf-library-cover-placeholder" aria-hidden="true">
                                        {#if doc.type === 'notebook'}<Notebook size={28} strokeWidth={1.5} />
                                        {:else}<FileText size={28} strokeWidth={1.5} />{/if}
                                    </div>
                                {/snippet}
                                {#if doc.availability}
                                    {@render coverFallback()}
                                {:else}
                                    {#key `${viewScope}/${coverPageId}`}
                                        <AuthImg
                                            paths={thumbPaths}
                                            refreshKey={thumbnailRefresh}
                                            paused={openingNotebook}
                                            beforeRevalidate={beforeCoverRevalidate}
                                            {watchThumbnail}
                                            alt=""
                                            class="absolute inset-0 h-full w-full object-cover object-top"
                                            placeholder={coverFallback}
                                        />
                                    {/key}
                                {/if}
                            </div>
                            <div class="wf-library-card-title" title={doc.name}>
                                {doc.name}
                                {#if doc.type !== 'notebook'}<span class="sr-only">({doc.type.toUpperCase()})</span>{/if}
                            </div>
                        </a>
                        {#if selecting}
                            <button type="button" class="bulk-card-select" aria-label={doc.name}
                                aria-pressed={selected.includes(doc.id)} onclick={() => toggleItem(doc.id)}>
                                <span class="bulk-check" data-checked={selected.includes(doc.id)} aria-hidden="true">
                                    {#if selected.includes(doc.id)}<Check size={14} strokeWidth={2.5} />{/if}
                                </span>
                            </button>
                        {/if}
                        {#if revision?.original.id === doc.id}
                            {#key revision}
                                <PdfRevision scope={viewScope} original={revision.original} file={revision.file}
                                    close={() => revision = null} saved={(id, name) => {
                                        savedRevision = { source: doc.id, id, name }
                                        revision = null
                                        void loadDocuments(transport(), true)
                                    }} />
                            {/key}
                        {:else}
                        <div class="wf-library-card-detail">
                            <div class="wf-library-card-meta">
                                <span class="shrink-0">{doc.pages.length} {doc.pages.length === 1 ? 'page' : 'pages'}</span>
                                {#if doc.availability}
                                    <span class="wf-library-card-caption">
                                        {doc.availability === 'fetching' ? 'Fetching from tablet' : 'On tablet'}
                                    </span>
                                {:else if caption}
                                    <span class="wf-library-card-caption truncate">{caption}</span>
                                {/if}
                            </div>
                            {#if !selecting}
                            {#if !doc.availability && doc.type === 'pdf' && !revision && !importBusy}
                                <input id={revisionInput} class="sr-only" type="file" accept=".pdf" tabindex="-1"
                                    aria-label={'Choose revised PDF for ' + doc.name}
                                    onchange={e => { const input = e.currentTarget; if (input.files?.length) startRevision(doc, Array.from(input.files)); input.value = '' }} />
                            {/if}
                            <DropdownMenu.Root>
                                <DropdownMenu.Trigger class="wf-library-card-menu-button"
                                    id={`library-card-actions-${doc.id}`}
                                    aria-label={`Actions for ${doc.name}`} title={`Actions for ${doc.name}`}>
                                    <ChevronDown size={16} aria-hidden="true" />
                                </DropdownMenu.Trigger>
                                <DropdownMenu.Portal>
                                    <DropdownMenu.Content class="wf-library-card-menu" align="end" sideOffset={1}>
                                        <DropdownMenu.Item onSelect={() => void openCardDialog('rename', doc)}>
                                            <Pencil size={16} aria-hidden="true" /> Rename
                                        </DropdownMenu.Item>
                                        {#if !doc.availability && doc.type === 'pdf'}
                                            <DropdownMenu.Item disabled={pdfDownloads.includes(doc.id)}
                                                onSelect={() => void downloadOriginalPdf(doc)}>
                                                <Download size={16} aria-hidden="true" /> Download original PDF
                                            </DropdownMenu.Item>
                                        {/if}
                                        <DropdownMenu.Item disabled={!!revision || !!importBusy} onSelect={() => void startSelection(doc.id)}>
                                            <SquareCheck size={16} aria-hidden="true" /> Select items
                                        </DropdownMenu.Item>
                                        <DropdownMenu.Item data-testid={`move-open-${doc.id}`}
                                            onSelect={() => void openCardDialog('move', doc)}>
                                            <FolderInput size={16} aria-hidden="true" /> Move
                                        </DropdownMenu.Item>
                                        {#if !doc.availability && doc.type === 'notebook' && doc.pages.length <= 32}
                                            <DropdownMenu.Item aria-label={`Recover shapes for ${doc.name}`}
                                                onSelect={() => (duplicateTarget = doc)}>
                                                <Shapes size={16} aria-hidden="true" /> Recover shapes
                                            </DropdownMenu.Item>
                                        {/if}
                                        {#if !doc.availability && doc.type === 'pdf' && !revision && !importBusy}
                                            <DropdownMenu.Item onSelect={() => document.getElementById(revisionInput)?.click()}>
                                                <FilePenLine size={16} aria-hidden="true" /> Revise PDF
                                            </DropdownMenu.Item>
                                        {/if}
                                    </DropdownMenu.Content>
                                </DropdownMenu.Portal>
                            </DropdownMenu.Root>
                            {/if}
                        </div>
                        {#if pdfDownloadError?.id === doc.id}
                            <p role="alert" class="mt-1 text-xs" style="color: var(--red)">{pdfDownloadError.message}</p>
                        {/if}
                        {#if savedRevision?.source === doc.id}
                            {@const draft = docs.find(d => d.id === savedRevision?.id)}
                            <p role="status" class="mt-1 text-[11px] text-gray-9">
                                {#if draft?.pages[0]}
                                    <a class="wf-nav underline" href={'/app/' + encodeURIComponent(draft.id) + '/' + encodeURIComponent(draft.pages[0].id)}>Open {savedRevision.name} ↗</a>
                                {:else}Saved {savedRevision.name}{/if}
                            </p>
                        {/if}
                        {/if}
                        </div>
                    {/if}
                {/each}
            </div>
        {/if}
    </main>

    {#if viewScope && duplicateTarget}
        {#key duplicateTarget}
            <DuplicateRecovery scope={viewScope} target={duplicateTarget} documents={docs} close={() => (duplicateTarget = null)} />
        {/key}
    {/if}
    {#if viewScope}
        <dialog bind:this={cardDialog} class="wf-dialog wf-library-dialog" aria-labelledby="library-action-title"
            data-testid={cardAction && cardAction.kind !== 'rename' ? 'move-dialog' : undefined}
            oncancel={event => {
                event.preventDefault()
                if (!renameBusy && !bulkMoveBusy) closeCardDialog()
            }}
            onpointerdown={event => {
                if (renameBusy || bulkMoveBusy || event.target !== cardDialog) return
                const bounds = cardDialog.getBoundingClientRect()
                if (event.clientX < bounds.left || event.clientX > bounds.right ||
                    event.clientY < bounds.top || event.clientY > bounds.bottom) closeCardDialog()
            }}>
            {#if cardAction?.kind === 'rename'}
                <h3 id="library-action-title">Rename {cardAction.doc.type === 'notebook' ? 'notebook' : 'file'}</h3>
                <form onsubmit={event => { event.preventDefault(); void renameDocument() }}>
                    <label class="block">
                        Name
                        <input bind:this={renameField} bind:value={renameValue} class="wf-dialog-input"
                            maxlength={256} readonly={renameBusy} required />
                    </label>
                    {#if renameError}<p class="mt-2" role="alert">{renameError}</p>{/if}
                    <div class="wf-dialog-actions">
                        <button type="button" class="wf-dialog-button" onclick={closeCardDialog} disabled={renameBusy}>Cancel</button>
                        <button type="submit" class="wf-dialog-button wf-library-dialog-primary" disabled={renameBusy || !renameValue.trim() || renameValue.trim() === cardAction.doc.name}>
                            {renameBusy ? 'Renaming…' : 'Rename'}
                        </button>
                    </div>
                </form>
            {:else if cardAction}
                {@const bulk = cardAction.kind === 'bulk-move'}
                <h3 id="library-action-title">Move {cardAction.kind === 'bulk-move'
                    ? `${cardAction.ids.length} ${cardAction.ids.length === 1 ? 'item' : 'items'}`
                    : cardAction.doc.type === 'notebook' ? 'notebook' : 'file'}</h3>
                {#if cardAction.kind === 'move'}
                    <p class="wf-library-move-name" title={cardAction.doc.name}>{cardAction.doc.name}</p>
                {/if}
                <nav class="wf-library-move-path" aria-label="Destination path">
                    {#each movePath as folder, index (folder.id)}
                        {#if index > 0}<ChevronRight size={14} aria-hidden="true" />{/if}
                        {#if index === movePath.length - 1}
                            <span bind:this={moveLocation} tabindex="-1" aria-current="location" title={folder.name}>{folder.name}</span>
                        {:else}
                            <button type="button" disabled={bulkMoveBusy || !canMoveInto(folder.id, movingIds, docs)}
                                onclick={() => void browseMoveFolder(folder.id)} title={folder.name}>{folder.name}</button>
                        {/if}
                    {/each}
                </nav>
                {#if moveFolders.length}
                    <ul class="wf-library-move-list" aria-label="Folders">
                        {#each moveFolders as folder (folder.id)}
                            <li>
                                <button type="button" class="wf-library-folder" title={folder.name}
                                    disabled={bulkMoveBusy || !canMoveInto(folder.id, movingIds, docs)}
                                    onclick={() => void browseMoveFolder(folder.id)}>
                                    <FolderClosed size={20} class="shrink-0" aria-hidden="true" />
                                    <span class="wf-library-folder-name">{folder.name}</span>
                                    <ChevronRight size={16} class="ml-auto shrink-0" aria-hidden="true" />
                                </button>
                            </li>
                        {/each}
                    </ul>
                {:else}
                    <p class="wf-library-move-empty">No subfolders</p>
                {/if}
                {#if bulk && bulkError}<p class="mt-2" role="alert">{bulkError}</p>{/if}
                <div class="wf-dialog-actions">
                    <button type="button" class="wf-dialog-button" onclick={closeCardDialog} disabled={bulkMoveBusy}>Cancel</button>
                    <button type="button" class="wf-dialog-button wf-library-dialog-primary"
                        disabled={bulkMoveBusy || !canUseMoveFolder || moveFolder === (cardAction.kind === 'bulk-move' ? currentFolder : cardAction.doc.parent)}
                        onclick={() => void (bulk ? submitBulkMove(moveFolder) : pickMoveDestination(moveFolder))}>
                        {bulkMoveBusy ? 'Moving…' : 'Move here'}
                    </button>
                </div>
            {/if}
        </dialog>
    {/if}
</div>


<style>
    .bulk-toolbar {
        position: fixed;
        z-index: 20;
        inset-block-end: max(1rem, env(safe-area-inset-bottom));
        inset-inline-start: 50%;
        transform: translateX(-50%);
        display: flex;
        width: max-content;
        max-width: calc(100% - 1.5rem);
        flex-wrap: wrap;
        align-items: center;
        justify-content: center;
        gap: 0.25rem;
        padding: 0.25rem;
        border: 1px solid var(--library-edge);
        border-radius: 12px;
        background: var(--gray-0);
        box-shadow: 0 6px 24px #2426251c;
        font: 500 0.875rem system-ui, sans-serif;
    }
    .bulk-toolbar > span { margin-inline: 0.5rem; color: var(--library-muted); }
    .bulk-action {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 0.375rem;
        min-height: 44px;
        padding-inline: 0.75rem;
        border: 1px solid transparent;
        border-radius: 8px;
        color: #30342e;
        cursor: pointer;
    }
    .bulk-action:enabled:hover { background: var(--library-selection); }
    .bulk-action:disabled, .wf-library-move-list button:disabled { opacity: 0.5; cursor: not-allowed; }
    .bulk-primary { background: var(--library-control); }
    .bulk-feedback { margin-bottom: 1rem; font-size: 0.875rem; color: var(--library-muted); }
    .bulk-feedback[role='alert'] { color: #8c321e; }
    .bulk-folder-wrap { position: relative; min-width: 0; }
    .bulk-folder { width: 100%; -webkit-touch-callout: none; }
    .bulk-folder-entry {
        position: absolute;
        inset-block: 0;
        inset-inline-end: 0;
        display: grid;
        width: 2.5rem;
        place-items: center;
        border-radius: 8px;
        background: var(--library-control);
        color: #30342e;
        opacity: 0;
        pointer-events: none;
        cursor: pointer;
    }
    .bulk-folder-entry:focus-visible {
        opacity: 1;
        outline: 2px solid var(--blue);
        outline-offset: -2px;
        pointer-events: auto;
    }
    @media (hover: hover) {
        .bulk-folder-wrap:is(:hover, :focus-within) .bulk-folder-entry { opacity: 1; pointer-events: auto; }
        .bulk-folder-entry:hover { background: var(--library-selection); }
    }
    .bulk-card-select { position: absolute; inset: 0; z-index: 1; width: 100%; border-radius: 8px; cursor: pointer; }
    .bulk-card-select:focus-visible, .bulk-action:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
    .bulk-check {
        display: grid;
        place-items: center;
        flex: none;
        width: 1.25rem;
        height: 1.25rem;
        border: 1px solid #6e756d;
        border-radius: 5px;
        background: #fff;
        color: #fff;
    }
    .bulk-card-select .bulk-check { position: absolute; top: 0.5rem; right: 0.5rem; }
    .bulk-folder-check { margin-inline-start: auto; }
    .bulk-check[data-checked='true'] { border-color: #34463b; background: #34463b; }
    .wf-library-folder[data-bulk-selected='true'] { border-color: #647469; background: var(--library-selection); }
    .wf-library-card[data-bulk-selected='true'] .wf-library-cover { outline: 2px solid #647469; outline-offset: 2px; }
</style>
