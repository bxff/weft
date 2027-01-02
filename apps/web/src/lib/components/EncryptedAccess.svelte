<script lang="ts">
    import { startTiming } from '../../../../../packages/sync-engine/src/local-timing'
    import { syncUpdate, unsafeRestoreText } from '../../../../../device/revisions/offline'
    import { formatBytes } from '$lib/utils'
    import type { Access } from '$lib/keys'
    import SiteHeader from './SiteHeader.svelte'
    import AccountDataControls from './AccountDataControls.svelte'
    import { currentUserLabel, signOut } from '$lib/auth'
    import { Search, ArchiveRestore, ArrowDownUp, ArrowLeft, ArrowUpRight, Check, ChevronDown, ChevronRight, Cloud, CloudOff, Copy, Download, History, FileText, FolderInput, Shapes, SquareCheck, Pencil, Pin, PinOff, Trash2, Upload } from '@lucide/svelte'
    import syncPaused from './sync-paused.svg?inline'
    import { LibraryAccess, type StorageUsage } from '$lib/library-access'
    import LibrarySignIn from './LibrarySignIn.svelte'
    import SyncSelection from './SyncSelection.svelte'
    import { forgetInstaller, installer, sendProfile } from '$lib/tablet-connect'
    import LibrarySettings from './LibrarySettings.svelte'
    import LibraryKeys from './LibraryKeys.svelte'
    import { DropdownMenu } from 'bits-ui'
    import LibraryDialog, { folderPath } from './LibraryDialog.svelte'
    import NotebookHeader from './NotebookHeader.svelte'
    import BranchPanel from '../branches/BranchPanel.svelte'
    import type { Branches, BranchSummary } from '../../../../../device/revisions/branches'
    import { SyncPass } from '../../../../../device/revisions/transfer'
    import { watchChanges } from '../../../../../device/revisions/watch'
    import TabletSync from './TabletSync.svelte'
    import LibrarySearch from './LibrarySearch.svelte'
    import { SvelteMap } from 'svelte/reactivity'
    import type { Index } from '$lib/library-search'
    import type { ImportItem } from '$lib/import-file'
    import LibraryGrid from './LibraryGrid.svelte'
    import LibraryCreate from './LibraryCreate.svelte'
    import PdfRevision from './PdfRevision.svelte'
    import Editor from '../Editor.svelte'
    import { loadNotebookEditor } from '../loadNotebookEditor'
    import { NotebookPdf, inspectPdf } from '../pdf-render'
    import type { NotebookPage } from '../tldraw/controller'
    import { onDestroy, onMount, tick, untrack } from 'svelte'
    import { pushState, replaceState } from '$app/navigation'
    import { place } from '$lib/library-link'
    import { reachesRestoreLimit } from '$lib/restore-text'
    import { openNotebookWithDeadline, type ReplayProgress } from '$lib/open-deadline'

    type Client = typeof import('../../../../../device/revisions/client')
    type Library = Awaited<ReturnType<Client['Library']['recover']>>
    type Session = Awaited<ReturnType<Client['Notebook']['recover']>>
    type Original = NonNullable<Awaited<ReturnType<Library['originalHistory']>>>
    type PageHistory = Awaited<ReturnType<Session['book']['editorHistory']>> & {
        origin?: Original | undefined
        original?: Awaited<ReturnType<Original['open']>>
    }
    type RemovedPage = PageHistory['removed'][number]
    const historyTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' })
    function historyLabel(group: PageHistory['groups'][number]) {
        if (!group.time || group.time > 8.64e15) return 'Saved on this page'
        const count = group.versions.length
        return historyTime.format(group.time) + (count > 1 ? ' · ' + count + ' saves' : '') +
            (group.skew ? ' · Device clock differs' : '')
    }
    type Item = ReturnType<Library['list']>[number]

    let { access, settings, deleted }: { access: Access; settings: boolean; deleted: (key: string, message: Promise<string>) => void } = $props()
    let account = $state.raw<LibraryAccess>()
    let library = $state.raw<Library>()
    let managing = $state(false)
    let recovering = $state(false)
    let profile = $state<{ name: string; data: string }>()
    let terms = $state<HTMLDialogElement>()
    let accepted = false
    let requested: File | undefined
    let search = $state<{ query: string; tag: string; kind: string; index: Index }>()
    function toggleSearch() {
        search = search ? undefined : { query: '', tag: '', kind: '', index: new SvelteMap() }
    }
    let folder = $state('')
    let entries = $state.raw<Map<string, Item>>(new Map())
    let trash = $state.raw<Map<string, Item>>(new Map())
    const inTrash = $derived(folder === 'trash' || trash.has(folder))
    const here = (item: Item) => item.trashed && !trash.has(item.metadata.parent) ? 'trash' : item.metadata.parent
    let selection = $state.raw<Item[]>([])
    let policy = $state.raw<Library['syncWindow']>()
    let usage = $derived(account?.usage)
    function onPlan(free: boolean, current: StorageUsage) {
        usage = current
        if (policy) policy = { ...policy, free, limit: current.limit }
    }
    let syncDialog = $state<HTMLDialogElement>()
    let subject = $state.raw<Item>()
    let syncClose = $state<HTMLButtonElement>()
    let syncError = $state('')
    const selected = $derived(subject && (subject.trashed ? trash : entries).get(subject.document))
    const kind = $derived(selected?.kind === 'pdf' ? 'PDF' : selected?.kind === 'epub' ? 'book' : 'notebook')
    const allowance = $derived.by(() => {
        const n = policy?.limit ?? 0
        for (const [unit, size] of [['GiB', 2 ** 30], ['MiB', 2 ** 20], ['KiB', 1024]] as const)
            if (n >= size && n % size === 0) return n / size + ' ' + unit
        return n.toLocaleString() + ' bytes'
    })
    const limited = $derived(policy?.capacity ? 'Weft is out of server space. Try again later.'
        : policy?.paused ? 'An upload needs more space. Keep your tablet online so Weft can make room.' : '')

    let syncPage: string | undefined
    async function showSync(item?: Item, page?: string) {
        syncPage = page
        subject = item
        syncError = error = ''
        await tick()
        syncDialog?.showModal()
    }

    let paused = $state(false)
    let needsUpdate = $state(false)
    let waiting = $state(false)
    let heldEdits = $state.raw<Library['heldEdits']>({ paused: [], trash: [] })
    let connected = $state(navigator.onLine)
    const mode = () => !access.localOnly && navigator.onLine ? 'prefer-online' : 'local'
    const card = (item: Item) => ({
        id: item.document, parent: item.metadata.parent, name: item.metadata.visibleName, type: item.kind,
    })
    const cards = $derived([...entries.values()].map(card))
    const path = $derived(inTrash
        ? [{ id: 'trash', name: 'Trash' }, ...folderPath(folder, [...trash.values()].map(card))]
        : folderPath(folder, cards))
    type Match = Awaited<ReturnType<Library['recoverShapes']>> & { original: string }
    let editing = $state.raw<{ kind: 'move' | 'rename' | 'revise' | 'recover' | 'duplicate'; item: Item; file?: File; match?: Match }>()
    let fileTarget = $state('')
    let grid = $state<ReturnType<typeof LibraryGrid>>()
    let identity = $state<string | null>(null)
    onMount(() => {
        if (access.signedIn()) void currentUserLabel().then(label => {
            if (access.signedIn()) identity = label
        }).catch(() => {})
    })
    function leave() {
        access.close()
        void signOut().finally(() => location.reload())
    }
    function dismiss() {
        const id = editing?.item.document
        editing = undefined
        error = ''
        void tick().then(() => {
            const trigger = document.getElementById('library-card-actions-' + id)
                ?? document.getElementById('library-sort-trigger') ?? document.getElementById('library-settings')
            trigger?.focus({ preventScroll: true })
        })
    }
    const sorts = { lastModified: 'Last modified', lastOpened: 'Last opened', created: 'Date created', name: 'Name', size: 'Synced size' }
    type Sort = keyof typeof sorts
    let sortMode = $state<Sort>('lastModified')
    onMount(() => {
        try {
            const saved = localStorage.getItem('weft-library-sort')
            if (saved && Object.hasOwn(sorts, saved)) sortMode = saved as Sort
        } catch { /* Optional preference. */ }
    })
    function changeSort(mode: string) {
        sortMode = mode as Sort
        try { localStorage.setItem('weft-library-sort', mode) } catch { /* Keep it for this tab. */ }
    }
    const byName = (a: Item, b: Item) => a.metadata.visibleName.localeCompare(b.metadata.visibleName)
    // Visits, local edits and upload receipts do not change the directory.
    // Share only an invalidation, then read values from our own library.
    let captions = $state(0)
    let searchRevision = $state(0)
    async function peerDirectory(open: Library) {
        if (await open.browserDirectoryChanged().catch(() => true) && open === library) directoryChanged()
    }
    async function peerDownload(book: Session['book']) {
        // A sibling can verify a download even when our live feed missed
        // the update. Ignore unrelated Main journals. A branch may also
        // need a change to its parent, so keep its normal reconciliation.
        if (!branch && !await book.main.localChanged().catch(() => true)) return
        if (document.hidden || watchedBook !== book || archivedBranch || !access.current() || access.localOnly) return
        hint()
        pageChanged()
    }
    $effect(() => library?.watchBrowserChanges((field, peer) => {
        // A hidden sibling can deliver the last edit of a tab that closed.
        if (field === 'content' || field === 'lastModified' || field === 'lastOpened') schedule(650, true)
        if (document.hidden) {
            // Defer the read until the usual wake. A prior reply may
            // still be outstanding when a sibling pauses this editor.
            if (peer && field === 'directory' && background) pendingDirectory = true
            return
        }
        if (peer && field === 'directory' && library) void peerDirectory(library)
        const content = field === 'content' || field === 'received'
        if (peer && field === 'received' && watchedBook) void peerDownload(watchedBook)
        else if (content && watchedBook && !navigator.onLine) hint()
        // Another tab may have delivered our last edit. A receipt can
        // prompt a check, but only exchange() can confirm this canvas.
        if (field === 'size' && canvas && !canvas.preview && !access.localOnly && (background || awaitingReceipt())) {
            receiptView = canvas
            if (!background) hint()
        }
        if (canvas) return
        if (field === sortMode || content) captions++
        if (content || field === 'lastModified' || field === 'size') searchRevision++
    }))
    const dateList = $derived([...entries.keys(), ...trash.keys()].sort().join())
    let dates = $state.raw<{ mode: Sort; values: Map<string, number> }>()
    $effect(() => {
        void captions
        if (!library || settings || canvas || (sortMode !== 'lastOpened' && sortMode !== 'lastModified')) return
        void dateList
        const mode = sortMode
        let active = true
        void library.browserDates(mode).then(values => { if (active) dates = { mode, values } }).catch(() => {})
        return () => { active = false }
    })
    const date = (item: Item) => sortMode === 'created' ? Number(item.metadata.createdTime) || 0 :
        Math.max(dates?.mode === sortMode ? dates.values.get(item.document) ?? 0 : 0,
            Number(sortMode === 'lastOpened' ? item.metadata.lastOpened : item.metadata.lastModified) || 0)
    let sizes = $state.raw<Map<string, number>>()
    const sizeList = $derived(sortMode === 'size' && [...entries.values()]
        .filter(item => item.kind !== 'folder' && !item.availability).map(item => item.document).join())
    $effect(() => {
        if (!sizeList || !library || canvas || !connected || access.localOnly) {
            sizes = undefined
            return
        }
        void captions
        const request = new AbortController()
        void library.syncedSizes(request.signal).then(values => {
            if (!request.signal.aborted) sizes = values
        }).catch(() => {})
        return () => request.abort()
    })
    const size = (item: Item) => item.availability ? 0 : sizes?.get(item.document) ?? 0
    const order = (item: Item) => sortMode === 'name' ? 0 : sortMode === 'size' ? size(item) : date(item)
    function caption(item: Item) {
        if (sortMode === 'size') {
            const n = size(item)
            return n ? formatBytes(n) : ''
        }
        const time = date(item)
        return time > 0 ? new Date(time).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
            : sortMode === 'lastOpened' ? 'Never opened' : ''
    }
    // Hide just this card while the directory write is pending. Keep the
    // verified maps intact so a rejected move reveals the latest listing.
    let trashing = $state.raw<Item>()
    let filing = $state('')
    const visible = $derived([...(inTrash ? trash : entries).values()].filter(item =>
        here(item) === folder && item.document !== trashing?.document))
    const folders = $derived(visible.filter(item => item.kind === 'folder').sort(byName))
    const notebooks = $derived(visible.filter(item => item.kind !== 'folder').sort((a, b) =>
        Number(!!b.metadata.pinned) - Number(!!a.metadata.pinned) || order(b) - order(a) || byName(a, b)))
    const tabletHolders = $derived([...entries.values()].filter(item => item.availability === 'tablet').map(item => item.tabletDevice))
    const syncLabel = (item: Item) => item.availability === 'tablet' ? 'Not syncing'
        : item.availability === 'requested' ? 'Waiting for tablet' : 'Syncing'

    function list() {
        policy = library!.syncWindow
        heldEdits = library!.heldEdits
        const items = library!.list()
        if (settings) selection = items
        const live = new Map<string, Item>(), removed = new Map<string, Item>()
        for (const item of items) if (!item.excluded) (item.trashed ? removed : live).set(item.document, item)
        entries = live
        trash = removed
        // A hold or move to Trash unmounts BranchPanel without a close
        // event. Restoring this book must also restore the live editor.
        if (!active || active.availability) branchDialog = false
        // A later policy refresh cannot turn a held view into a new visit.
        if (active?.availability) visited = true
        if (active) folder = here(active)
        if (!entries.has(folder) && !inTrash) folder = ''
        if (!busy) address()
    }
    let busy = $state(false)
    let opening = $state.raw<{ name: string; signal: AbortSignal; ready(): void; stop: AbortController }>()
    const cancelledOpen = Symbol('Cancelled opening')
    let retryOpen = $state.raw<{ document: string; page?: string | undefined; branch?: string | undefined }>()
    let saving = $state(false)
    let error = $state('')
    let pageFiles = $state.raw<{ page: string; ink: Blob | null; shapes: Blob | null }>()

    let session = $state.raw<Session>()
    let inspecting = $state(false)
    let branches: Branches | undefined
    let branch = $state.raw<BranchSummary>()
    let branchDialog = $state(false)
    const branchPath = $derived(branch ? 'branch/' + branch.id + '/' : '')
    const archivedBranch = $derived(!!branch && branch.state !== 'active')
    const active = $derived(session && (inspecting ? trash : entries).get(session.document))
    const excluded = $derived(!!(library && session && !active))
    const pageBase = $derived(library && session && !excluded && !active?.availability
        ? '/library#' + library.id + '/app/' + session.document + '/' + branchPath : undefined)
    const renameTitle = $derived.by(() => {
        // Pin the listing revision when editing starts, including across a peer rename.
        const item = active
        if (branch || !item || item.trashed || item.availability || access.localOnly || !connected) return
        return async (name: string, keyboard: boolean) => {
            await update(item, { name })
            // The working indicator temporarily replaces the header.
            if (keyboard && active?.document === item.document) header?.focusTitle()
        }
    })
    let pages = $state<string[]>([])
    let names = $state.raw<Record<string, string>>({})
    let title = $state('')
    let index = $state(0)
    let displayed = $state('')
    let preview = $state.raw<PageHistory & { selected: RemovedPage | undefined; sheets: string[]; position: number }>()
    function originalUnavailable(history?: PageHistory) {
        if (!history?.original) return false
        const source = entries.get(history.original.document)
        return excluded || !!active?.availability || !source || !!source.availability
    }
    const originalPaused = $derived(originalUnavailable(preview))
    let retained = $state.raw<{ canvas: NotebookPage; revision: string; page: string }>()
    let tools: NonNullable<NotebookPage['tools']> = {}
    let menuTarget = $state<HTMLSpanElement>()
    let draftTarget = $state<HTMLDivElement>()
    let canvas = $state.raw<NotebookPage>()
    let editor = $state.raw<ReturnType<typeof Editor>>()
    let header = $state.raw<ReturnType<typeof NotebookHeader>>()
    const watchedBook = $derived(!excluded && !active?.availability && canvas && !canvas.preview && !branchDialog && session?.book)
    let status = $state('')
    let pendingShapes = $state(false)
    // A local page is immediately editable. Only a successful exchange
    // that reached this canvas can vouch for what the reader sees.
    let verification = $state<'checking' | 'retry'>()
    const message = $derived(pendingShapes && (status === 'saved' || status === 'synced') ? 'Saving…'
        : status === 'saved' ? 'Saved in this browser.'
        : status && status !== 'synced' ? status
        : watchedBook && !connected ? 'Editing offline.'
        : watchedBook && verification === 'retry' ? 'Couldn’t check for updates. Weft will retry.'
        : watchedBook && verification ? 'Checking for updates…'
        : status === 'synced' ? 'Synced with Weft.' : status)
    let notice = $state<'saving' | { error: string }>()
    let pendingText = $state(false)
    let hiddenShapes = $state.raw<unknown[]>([])
    let recovered = $state.raw<{ text: string, remove(): Promise<void> }[]>([])
    let typing = $state(false)

    let pdf = new NotebookPdf()
    let background: { stop: AbortController; task: Promise<void>; pass: SyncPass | undefined } | undefined
    let pendingDirectory = false
    let pendingPage: Session['book'] | true | undefined
    let nextPageProbe = 0
    let onPageHint: (() => void) | undefined
    let drainFirst = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let due = 0
    let visiblePage = $state(!document.hidden)
    let directoryLive = false, notebookLive = false, deferred = false
    let pendingHint: boolean | (() => boolean) = false
    // Tabs without a shared listener can consume every HTTP/1 connection
    // with idle watches. Keep a connection for edits by polling instead.
    const listen = $derived(!!navigator.locks?.request && visiblePage && connected && !settings && !managing && !access.localOnly)
    const watchedBranch = $derived(branch?.id)

    // The editor already groups changes into durable saves. Coalesce
    // notifications within a frame, then start the first available turn.
    const editWake = 16

    // One possible refresh per burst, not one per connection. Hints received
    // during a poll must still get a turn after its older reads finish.
    function requestCheck(delay: number, covered?: () => boolean) {
        if (!access.current() || document.hidden || access.localOnly) return
        if (watchedBook) verification = 'checking'
        pendingHint = covered ?? true
        if (!background || !covered) schedule(delay)
    }
    function hint(covered?: () => boolean) {
        // A second hint may refer to a different edit or the directory.
        if (pendingHint) pendingHint = true
        else requestCheck(covered ? 0 : editWake, covered)
    }
    function pageChanged(live?: Session['book']) {
        // A peer download already advanced IndexedDB. Reconcile it
        // before choosing a prefix for the next network request.
        if (pendingPage !== true) pendingPage = live ?? true
        nextPageProbe = 0
        onPageHint?.()
    }

    function directoryChanged() {
        pendingDirectory = true
        hint()
    }
    $effect(() => {
        if (!listen || !library) return
        const close = watchChanges([library.events(access.scope.key)], access.signal, directoryChanged, live => {
            directoryLive = live
            if (!live) schedule()
        })
        return () => { directoryLive = false; close() }
    })
    $effect(() => {
        void watchedBranch
        if (!listen || !watchedBook) return
        nextPageProbe = 0
        const close = watchChanges(watchedBook.events(access.scope.key), access.signal, covered => {
            hint(covered)
            pageChanged(watchedBook || undefined)
        }, live => {
            notebookLive = live
            if (!live) schedule()
        })
        return () => { notebookLive = false; close() }
    })

    $effect(() => {
        if (access.localOnly) {
            clearTimeout(timer)
            timer = undefined
            background?.stop.abort()
            terms?.close()
            syncDialog?.close()
            editing = undefined
            imports = []
            skippedImports = ''
            managing = false
            profile = undefined
            sent = undefined
        }
    })

    // Revoking the account stops network work immediately. The open
    // notebook keeps its own lifetime for the last encrypted local save.
    const journal = new AbortController()
    export function finishEditing() {
        clearTimeout(timer)
        background?.stop.abort()
        if (editor && !canvas?.preview) return editor.save()
    }

    onDestroy(() => {
        journal.abort()
        clearTimeout(timer)
        background?.stop.abort()
        pdf.close()
        preview?.original?.book.close()
        session?.book.close()
        library?.close()
    })

    async function poll(stop: AbortSignal, pass?: SyncPass) {
        let update = false, checked = false, probing = false
        let owner: Session | undefined
        // Firefox can recover connectivity after an offline reload without
        // dispatching an online event to the new document.
        connected = navigator.onLine
        const signal = pass?.signal ?? stop
        const open = library
        pendingDirectory = false
        const hinted = pendingPage
        if (!drainFirst) pendingPage = undefined
        const current = () => !signal.aborted && access.current() && open === library
        if (!connected) {
            if (!open || !watchedBook || archivedBranch || !access.signedIn()) return
            // IndexedDB can abort a read. Retry this hint once, even if
            // preparing the page changed the verification state.
            const retry = verification !== 'retry'
            try { await exchange(signal, 'local') }
            catch {
                if (current()) {
                    verification = 'retry'
                    if (retry) pendingHint = true
                }
            }
            return
        }
        try {
            // A different browser can pause sync while this page is open.
            // A foreground exchange can leave too little of the deadline
            // for a sibling. Reserve a fresh policy-checked pass if needed.
            const drainOnly = drainFirst && !!open
            // Consume the turn even if another directory race rejects it.
            drainFirst = false
            const foreground = watchedBook && !branch && session
            const reader = foreground ? {
                document: foreground.document, book: foreground.book,
                relistRequested() {
                    if (document.hidden) return false
                    const changed = pendingDirectory
                    pendingDirectory = false
                    return changed
                },
                hinted: hinted === foreground.book && listen && !document.hidden,
                onHint(start: () => void) {
                    const wake = () => {
                        if (pendingDirectory || pendingPage !== foreground.book || !listen || document.hidden || !current()) return
                        this.hinted = true
                        start()
                    }
                    onPageHint = wake
                    return () => { if (onPageHint === wake) onPageHint = undefined }
                },
                onRead: async (changed: boolean) => {
                    if (!current() || session !== foreground || !watchedBook || branch) return
                    if (changed) await exchange(signal, 'pulled')
                    // Directory-only hints can arrive on every rejected retry.
                    // Even an unchanged page consumed an inventory request.
                    // A new notebook hint cancels the cooldown immediately.
                    if (current() && session === foreground && !pendingPage && !foreground.book.editorUpdate())
                        nextPageProbe = performance.now() + 5000
                },
            } : undefined
            const probe = !drainOnly && performance.now() >= nextPageProbe ? reader : undefined
            probing = !!probe
            if (open && await open.refresh(signal, probe) && current()) {
                list()
                if (!excluded) canvas?.templates?.refresh?.()
            }
            probing = false
            if (!current()) return
            // Defer a stale handoff. Independent outboxes can continue because
            // the relay checks their exact listing guard before each write.
            if (pendingDirectory) pendingPage = undefined
            // History, Trash and Branches suspend this canvas. Keep its
            // session reserved below while unrelated saves still drain.
            if (!drainOnly && !pendingDirectory && watchedBook && session) {
                const parent = displayed
                owner = session
                try {
                    // A new GET covers hints through this point. An
                    // overlapping GET can predate a change, so keep those.
                    if (!probe?.hinted) pendingPage = undefined
                    await exchange(signal)
                    if (current()) {
                        checked = true
                        deferred = !!session?.book.editorUpdate()
                    }
                } catch (cause) {
                    // A new edit keeps its own save label. It must not
                    // strand the other notebooks in this session.
                    if (!current() || access.localOnly || !canvas || session !== owner) return
                    deferred = true
                    verification = 'retry'
                    const idle = editor?.idleNotebook()
                    if (!idle) waitingForIdle = canvas
                    const code = (cause as { status?: number })?.status
                    if (code === 426) update = true
                    else if (code === 409 || code === 423) {
                        if (status === 'synced') status = ''
                        if (await open?.refresh(signal) && current()) list()
                    } else if (code === 507 && idle && displayed === parent) {
                        status = 'Waiting for storage space. Weft will retry.'
                    }
                }
            }
            if (!current()) return
            needsUpdate = update
            if (!open) return
            // Let the active page keep receiving edits while a sibling
            // uploads. Coalesce hints during a read into one follow-up.
            // Only the full exchange can clear the pending policy check.
            let delay: ReturnType<typeof setTimeout> | undefined
            let reading: Promise<void> | undefined, readFailure: unknown
            let again = false
            const readHint = reader ? () => {
                if (delay !== undefined || readFailure || !current()) return
                if (reading) {
                    again = true
                    return
                }
                let received = false
                const read = open.foregroundRead({
                    ...reader,
                    async onRead(changed) {
                        await reader.onRead(changed)
                        received = true
                    },
                }, signal)
                delay = setTimeout(() => {
                    delay = undefined
                    if (!current() || session !== foreground || !watchedBook || branch || document.hidden) return
                    again = false
                    reading = read().catch(cause => { readFailure = cause }).finally(() => {
                        reading = undefined
                        if (onPageHint !== readHint) return
                        // A failed or ineligible probe leaves the full check
                        // pending. Do not retry it on every further stroke.
                        if (!received) onPageHint = undefined
                        else if (again) readHint?.()
                    })
                }, editWake)
            } : undefined
            onPageHint = readHint
            if (pendingPage) readHint?.()
            const retrying = await open.resumeEdits(signal, session, true).finally(async () => {
                clearTimeout(delay)
                if (onPageHint === readHint) onPageHint = undefined
                await reading
            })
            if (!current()) return
            if (readFailure) throw readFailure
            heldEdits = open.heldEdits
            if (policy && (session || selected?.availability || [...entries.values()].some(i => i.availability))) list()
            // Draining can change policy and the listing. Recheck before
            // exchanging the canvas and keep its outstanding send wakeup.
            paused = drainOnly
            if (drainOnly) requestCheck(180)
            waiting = retrying > heldEdits.paused.length + heldEdits.trash.length
        } catch (cause) {
            if (current()) {
                paused = true
                needsUpdate = update || (cause as { status?: number })?.status === 426
            }
        } finally {
            // A timed-out pass consumed its hint. A quiet live feed may
            // never send another one. Navigation aborts need no retry.
            if (!stop.aborted && access.current() && !access.localOnly && open === library) {
                if (pass?.expired) {
                    paused = true
                    // Even a successful foreground exchange may have
                    // consumed most of this pass before the drain expired.
                    if (probing || owner && owner === session) drainFirst = true
                }
                if (paused && !checked && watchedBook && !needsUpdate) {
                    if (verification !== 'retry') schedule(1000)
                    verification = 'retry'
                }
            }
        }
    }

    let receiptView: NotebookPage | undefined
    // A receipt and its follow-up can both arrive while the pen is down.
    // Recheck that canvas once on release, without polling through a gesture.
    let waitingForIdle: NotebookPage | undefined
    function resumeHandoff() {
        if (!waitingForIdle || waitingForIdle !== canvas) return
        waitingForIdle = undefined
        hint()
    }
    // Adoption briefly disables or replaces header buttons. Keep the
    // pressed control alive through pointer-up, even on a slow download.
    const headerPointers = new Set<number>()
    function releaseHeader(event?: PointerEvent) {
        if (!headerPointers.size) return
        if (event) headerPointers.delete(event.pointerId)
        else headerPointers.clear()
        if (!headerPointers.size) resumeHandoff()
    }
    // Dismissing the page picker or finishing a rename has no canvas
    // release event. An offline tab might get no further notifications.
    $effect(() => {
        if (header && !header.picking()) untrack(resumeHandoff)
    })
    const awaitingReceipt = () => status === 'saved' || paused || deferred
    let outgoing = false
    function interval() {
        // Sharing, a deferred canvas handoff and unconfirmed uploads can
        // all require work even when the watched streams have not advanced.
        if (paused || waiting || outgoing || library && !directoryLive ||
            session && (!notebookLive || deferred || branch?.links.some(role => role === 'edit' || branch?.previewAt === undefined))) return 5000
        return 30_000
    }
    function schedule(delay = interval(), send = false) {
        outgoing ||= send
        if (access.localOnly || (!canvas && !library) || managing || !access.current()) return
        // A retry or a second edit cannot postpone an earlier wakeup.
        const next = performance.now() + delay
        if (timer && due <= next) return
        clearTimeout(timer)
        due = next
        timer = setTimeout(() => {
            timer = undefined
            if (background) return // Its completion schedules the next pass.
            if (busy || editing?.kind === 'revise') return schedule(pendingHint ? 1000 : 5000)
            // Offline, only a visible editor with a fresh hint needs the
            // local journal. Keep the upload wakeup for reconnection.
            const offline = !navigator.onLine
            if (!access.current() || (offline ? document.hidden || !pendingHint : document.hidden && !outgoing)) return schedule(5000)
            const sending = outgoing
            pendingHint = false
            outgoing = false
            const stop = new AbortController()
            const pass = offline ? undefined : new SyncPass(stop.signal, 20_000)
            const task = poll(stop.signal, pass).finally(() => {
                pass?.close()
                if (background?.stop !== stop) return
                background = undefined
                // A busy editor may have deferred the handoff. Allow one
                // prompt follow-up per burst, even after an early receipt.
                const receipt = receiptView
                receiptView = undefined
                if (receipt && receipt === canvas && !access.localOnly && awaitingReceipt()) hint()
                const changed = outgoing
                outgoing ||= waiting || sending && (offline || paused || pendingDirectory)
                schedule(pendingHint || changed ? editWake : interval())
            })
            background = { stop, task, pass }
        }, delay)
    }

    function wake() {
        visiblePage = !document.hidden
        if (!visiblePage || !access.current()) return
        nextPageProbe = 0
        connected = navigator.onLine
        captions++
        searchRevision++
        viewed()
        requestCheck(0)
    }

    function syncStatus(held: string[]) {
        if (!held.length) return 'synced'
        const retained = session?.book.retainedPages(held) ?? []
        if (retained.length > 1)
            return retained.length + ' pages are saved in their original tablet format. Weft can’t merge edits on those pages yet.'
        if (retained.length) {
            const n = pages.indexOf(retained[0]!)
            return (n < 0 ? 'One page' : 'Page ' + (n + 1)) + ' is saved in its original tablet format. Weft can’t merge edits on that page yet.'
        }
        return held.length === 1 ? 'Weft couldn’t merge one version. Check History.'
            : 'Weft couldn’t merge ' + held.length + ' versions. Check History.'
    }

    async function exchange(signal: AbortSignal, mode: 'sync' | 'local' | 'pulled' = 'sync') {
        const { book } = session!
        const view = canvas!
        const parent = displayed
        // A pause or Trash hint can arrive after the listing succeeds,
        // while the page or the editor lock is still outstanding.
        const current = () => !access.localOnly && !signal.aborted && access.current() && canvas === view &&
            displayed === parent && (mode === 'local' || !pendingDirectory)
        let sharingIssue: string | undefined
        if (mode === 'sync' && branch && branches) {
            const remote = await branches.exchange(signal).catch(cause => {
                const issue = (cause as { sharing?: string })?.sharing
                if (!issue) throw cause
                // Keep the owner's editable copy in sync even when a guest
                // change or a new audience projection cannot be accepted.
                sharingIssue = (cause as { paper?: boolean })?.paper
                    ? 'A guest edited an earlier page or PDF. Revoke the edit link in Branches → Share to keep those edits separate.'
                    : issue === 'edit'
                    ? 'A public edit failed verification. Revoke the edit link in Branches → Share to keep it separate.'
                    : 'Sharing paused. Check this branch for unsupported pages or hidden layers.'
                return branch
            })
            if (!current() || !remote) return
            branch = remote
            if (archivedBranch) {
                status = 'Branch archived. Restore it to continue editing.'
                return
            }
        }
        // A read-only pull during window contention may hand off a
        // verified page, but only a full exchange confirms the outbox.
        const held = mode === 'local' ? await book.replayEditor()
            : mode === 'sync' ? await book.exchangeEditor(undefined, signal) : undefined
        if (!current()) return
        const target = book.editorUpdate()
        if (mode !== 'sync' && !target) return
        if (target) verification = 'checking'
        else editor?.imagesOnline()
        const idle = editor?.idleNotebook()
        if (!idle) {
            if (verification || status === 'saved') waitingForIdle = view
            return
        }
        waitingForIdle = undefined
        if (target) {
            const repair = book.editorRepair
            // Keep accepting input throughout the download. A pen stroke
            // or an unfinished text edit defers only the local handoff.
            const page = pages[index]!
            const order = await book.pages(target)
            const labels = await book.pageNames(target, order)
            const next = order.indexOf(page)
            const data = next < 0 ? undefined : await book.page(target, page, true)
            // Keep the canvas live while the browser grants the key lock.
            // Claim input only when this exact revision can be adopted.
            const claim = () => {
                if (!current() || watchedBook !== book || idle.localRevision !== parent) return
                if (editor?.idleNotebook() !== idle || header?.picking() || headerPointers.size) {
                    waitingForIdle = view
                    return
                }
                const restore = { foreground: busy, titleFocused: header?.titleFocused(), focus: editor?.captureFocus() }
                busy = true
                return restore
            }
            let handoff: ReturnType<typeof claim>
            try {
                const revision = await book.adoptEditor(parent, target, repair, () => {
                    handoff = claim()
                    return !!handoff
                })
                if (!revision || !access.current() || canvas !== view) return
                if (!data || book.editorAuthor !== view.journal.authorUuid ||
                    JSON.stringify(data.source) !== JSON.stringify(view.journal.source)) await readPage()
                else {
                    displayed = revision
                    pages = order
                    names = labels
                    if (view.templates && data.template) view.templates.changed?.(data.template)
                    index = next
                    try {
                        idle.refreshJournal(parent, { revision, ...data })
                    } catch {
                        // A failed projection must reopen the adopted page,
                        // never accept another edit against the old scene.
                        await readPage()
                    }
                }
            } catch {
                // Once the writer has adopted a replacement, the old
                // sheet must never accept new strokes.
                if (handoff && canvas === view && book.editorTip() !== parent) {
                    closeBook()
                    error = 'Couldn’t open the updated page. Reopen the document to try again.'
                }
                throw Error()
            } finally {
                if (handoff) busy = handoff.foreground
                if (handoff?.focus || handoff?.titleFocused) {
                    await tick()
                    if (access.current() && canvas === view && document.activeElement === document.body) {
                        if (handoff.titleFocused) header?.focusTitle()
                        else handoff.focus?.restore()
                    }
                }
                if (handoff) address()
            }
        }
        if (!held || signal.aborted || !access.current() || book !== session?.book) return
        const caughtUp = !book.editorUpdate()
        // The relay can announce our own save while its inventory is in
        // flight. Only a successful, displayed exchange can consume it.
        if (caughtUp && !held.length && !branch && typeof pendingHint === 'function' && pendingHint()) {
            pendingPage = undefined
            pendingHint = false
        }
        if (!pendingHint && caughtUp) verification = undefined
        status = book.main.disagreement
            ? 'These saves produced different pages on two devices. Weft kept both sets of edits and will check again.'
            : held.length ? syncStatus(held) : sharingIssue ?? syncStatus(held)
        if (!visited && !held.length && caughtUp) viewed()
    }

    // Reading the encrypted page can succeed even if the editor fails to load.
    // Count one foreground visit once the user can edit the notebook.
    let visited = false
    let readyPage: NotebookPage | undefined
    function viewed() {
        if (opening || branch || !canvas || canvas !== readyPage || canvas.preview || !session || excluded || active?.availability ||
            document.hidden || pendingLink || !access.current() || visited) return
        const current = session
        visited = true
        const saved = library ? library.markOpened(current.document, current.book, mode() === 'local') : current.book.viewed()
        void saved.catch(() => {
            if (session !== current || !access.current()) return
            visited = false
            status = 'Couldn’t save the last opened date. Weft will retry.'
        })
    }

    // A shallow history traversal does not run SvelteKit's navigation hooks.
    // Use the same save barrier as a click, serializing rapid Back/Forward.
    // A directory refresh can finish after the URL changes but before
    // hashchange runs. Only rewrite a hash we have followed or set ourselves.
    let handledHash = ''
    let pendingLink = $state(false)
    let following = $state(false)
    $effect(() => {
        if (pendingLink && library && !settings && !busy && !following) untrack(() => void follow())
    })

    // Paint the grid first, then warm the same modules used by Editor.
    // A click before the first frame starts the download alongside the journal.
    let warmed = false
    function warmEditor() {
        warmed = true
        void loadNotebookEditor().catch(() => {})
    }
    $effect(() => {
        if (warmed || settings || !library || !notebooks.some(item => !item.availability)) return
        let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(warmEditor) })
        return () => cancelAnimationFrame(frame)
    })

    let checkingAccount = $state(false)
    let section = 0
    export function switchSection(nextSettings: boolean, reset: () => void) {
        if (!library || !account || !access.signedIn() || session || busy || managing || profile ||
            imports.length || editing || terms?.open || syncDialog?.open) return
        const prior = account
        const opened = library
        return () => {
            const visit = ++section
            status = error = ''
            checkingAccount = nextSettings
            if (!nextSettings) {
                pendingLink = true
                return
            }
            selection = opened.list()
            // Never enable account actions from a stale or device-only profile.
            const current = () => visit === section && access.current() && opened === library
            void LibraryAccess.load(access).then(async fresh => {
                if (!fresh.recognized || await fresh.saved() !== await prior.saved()) {
                    if (current()) reset()
                } else if (current()) {
                    account = fresh
                    checkingAccount = false
                }
            }).catch(() => { if (current()) reset() })
        }
    }

    function address(push = false) {
        if (!library || settings || pendingLink || following || location.hash !== handledHash || !access.current()) return
        const target = canvas && session && pages[index] ? 'app/' + session.document + '/' + branchPath + pages[index]
            : folder ? 'folder/' + folder : ''
        const hash = target ? '#' + library.id + '/' + target : ''
        if (location.hash !== hash) (push ? pushState : replaceState)('/library' + hash, {})
        handledHash = hash
    }

    function enter(id: string) {
        // Back from a page restores the active search. Choosing a folder exits it.
        if (!following || id === 'trash') search = undefined
        folder = id
        status = error = ''
        address(true)
    }

    async function follow() {
        handledHash = location.hash
        pendingLink = false
        following = true
        try {
            if (editing || grid?.inDialog() || imports.length || terms?.open || profile || managing) return
            const link = place(location.hash)
            const id = link && (!link.scope || link.scope === library!.id) ? link.id : undefined
            const find = () => id ? entries.get(id) ?? trash.get(id) : undefined
            const item = find()
            if (location.hash && id !== 'trash' && (!item || (item.kind === 'folder') !== (link?.kind === 'folder'))) {
                error = 'This link is unavailable in this library.'
                return
            }
            syncDialog?.close()
            if (session && (!item || session.document !== item.document || inspecting !== !!item.trashed)) {
                await leavePage()
                if (session || pendingLink || !access.current()) return
                if (item && !find()) return
            }
            const target = find()
            if (target) await visit(target, link?.page, link?.branch)
            else enter(id === 'trash' ? 'trash' : '')
        } finally {
            following = false
            address()
        }
    }

    function closeBook() {
        visited = false
        readyPage = undefined
        pdf.close()
        pdf = new NotebookPdf()
        if (session) search?.index.delete(session.document)
        preview?.original?.book.close()
        session?.book.close()
        inspecting = branchDialog = false
        headerPointers.clear()
        branches = branch = undefined
        receiptView = waitingForIdle = undefined
        drainFirst = false
        verification = undefined
        session = canvas = preview = retained = undefined
        tools = {}
        recovered = []
        hiddenShapes = []
        displayed = ''
        pages = []
        names = {}
        title = ''
        index = 0
    }

    async function keepPageFiles(book: Session['book'], revision: string, page: string, signal?: AbortSignal) {
        const file = async (name: string) => {
            const bytes = await book.read(revision, page + '/' + name).catch(() => undefined)
            return bytes ? new Blob([bytes as BlobPart]) : null
        }
        const [ink, shapes] = await Promise.all([file('ink'), file('overlay')])
        if ((ink || shapes) && !signal?.aborted && access.current() && session?.book === book)
            pageFiles = { page, ink, shapes }
    }

    async function failedEditor(live: NotebookPage, message: string) {
        const attempt = opening
        if (canvas !== live || !attempt || !session) return
        if (message !== 'Could not load the editor.')
            await keepPageFiles(session.book, displayed, pages[index]!, attempt.signal)
        if (opening === attempt) attempt.stop.abort(Error(message))
    }

    async function readPage(requested?: number | string, history?: PageHistory, choice?: string | RemovedPage,
        progress?: () => void): Promise<void> {
        const book = session!.book
        const repair = book.editorRepair
        const attempt = opening, sheet = pdf
        // The copy remains the active notebook and URL even when previewing
        // an earlier version read from the original's separate journal.
        const reader = history?.original?.book ?? book
        const parent = inspecting ? session!.tip : history?.original ? book.editorTip() : history?.parent ?? book.editorTip()
        const selected = typeof choice === 'object' ? choice : undefined
        const version = inspecting ? parent : typeof choice === 'string' ? choice : selected?.revision ?? history?.versions[0]
        // Validate the exact target against a pulled update before replacing the canvas.
        const update = !inspecting && typeof requested === 'string' ? book.editorUpdate() : undefined
        const nav = await book.navigation(update ?? parent)
        attempt?.signal.throwIfAborted()
        if (repair !== book.editorRepair) return readPage(requested, history, choice)
        const order = nav.pages
        const next = typeof requested === 'string' ? order.indexOf(requested)
            : requested ?? (pages.length ? Math.max(0, order.indexOf(pages[index]!)) : nav.index)
        // Keep the live page and its address for Back. Only the read-only
        // journal and its assets use the removed page's identity.
        const page = history?.original?.page ?? selected?.page ?? order[next]
        if (!page) throw Error('Page link unavailable')
        // Recursive repair retries do not repeat these milestones.
        progress?.()
        if (update) await book.adoptEditor(parent, update, repair)
        const saved = version ?? book.editorTip()
        if (originalUnavailable(history)) throw Error('Original unavailable')
        const journal = await reader.editorPage(page, version).catch(async cause => {
            // Keep both original files available even if the saved page
            // cannot be parsed far enough to render a read-only preview.
            if (cause?.message === 'Invalid page overlay' || cause?.status === 422 || cause?.status === 413)
                await keepPageFiles(reader, saved, page, attempt?.signal)
            throw cause
        })
        const { source, revision } = journal
        // Back uses the live order. Sharing a historical version must use
        // that version's sheets, including pages since removed from Main.
        const sheets = history && !selected && !history.original ? await reader.pages(revision).catch(() => []) : order
        attempt?.signal.throwIfAborted()
        progress?.()
        const paper = source && source.fileIndex !== null
            ? await sheet.render([reader.editingScope, reader.editorRepair, source.pdfId].join('/'), source.fileIndex,
                () => reader.read(revision, 'pdf'), attempt?.signal ?? access.signal)
            : undefined
        if (!access.current() || session?.book !== book || attempt?.signal.aborted) return sheet.close()
        if (attempt && !paper) sheet.close()
        if (repair !== book.editorRepair) return readPage(requested, history, choice)
        // Only keep a fully saved editor if syncing for History did not
        // replace its journal. Restore and page switches open a fresh one.
        if (!history) retained = undefined
        else if (!preview && canvas && pages[index] === page && book.editorTip() === displayed &&
            editor?.idleNotebook()?.localRevision === displayed) {
            retained = { canvas, revision: displayed, page }
        }
        if (preview?.original && history?.original !== preview.original) preview.original.book.close()
        preview = history && { ...history, selected, sheets, position: sheets.indexOf(page) }
        displayed = journal.revision
        index = next
        pages = order
        names = nav.names
        title = nav.title
        const owner = library
        const labels = history || inspecting ? undefined : book.localText(page)
        const photos = $state({ missing: false })
        // A live editor stays mounted under History. Its latest adopted
        // photo can differ from both the preview and its initial journal.
        const assetRevision = (): string => canvas === view ? displayed
            : retained?.canvas === view ? retained.revision : journal.revision
        const view: NotebookPage = {
            preview: !!history || inspecting, paper,
            tools: history || inspecting ? undefined : tools,
            camera: history || inspecting ? undefined : nav.camera(page),
            templates: journal.template && owner ? {
                current: history?.versions[0] === revision ? history.template ?? journal.template : journal.template,
                load: () => owner.templates(),
                pick: template => { if (!view.preview && canvas === view) void changePage({ template }) },
            } : undefined,
            current: () => access.current() && !attempt?.signal.aborted && session?.book === book && !originalUnavailable(history),
            ready: () => {
                if (canvas !== view || !view.current()) return
                if (!view.preview) {
                    readyPage = view
                    resumeHandoff()
                }
                attempt?.ready()
                void labels?.prior().then(copies => {
                    if (canvas === view && access.current()) recovered = copies
                }).catch(() => {
                    if (canvas === view) notice = { error: 'Couldn’t check this browser for unsaved text.' }
                })
                if (!view.preview && typeof requested === 'number') void nav.remember(page).catch(() => {})
                viewed()
            },
            photos,
            assetFingerprint: name => {
                if (originalUnavailable(history)) return
                return reader.fileFingerprint(assetRevision(), page + '/' + name)
            },
            asset: async (name, signal) => {
                if (originalUnavailable(history)) throw Error('Original unavailable')
                return reader.read(assetRevision(), page + '/' + name, signal)
            },
            status: message => {
                if (canvas !== view) return
                if (message === 'saved') {
                    notice = undefined
                    status = message
                } else notice = message
            },
            pointerReleased: () => { if (canvas === view) resumeHandoff() },
            editingText: active => {
                if (canvas !== view) return
                typing = active
                if (!active) resumeHandoff()
            },
            pendingShapes: pending => {
                if (canvas !== view) return
                pendingShapes = pending
                if (!pending) resumeHandoff()
            },
            hiddenShapes: shapes => { if (canvas === view) hiddenShapes = shapes },
            pendingText: async (text, final) => {
                if (final) {
                    if (canvas !== view || !labels) throw Error('Page closed')
                    await labels.save(text)
                    pendingText = false
                    return
                }
                if (canvas !== view || !labels || !text && !pendingText) return
                pendingText = !!text
                try { await labels.save(text) }
                catch {
                    if (canvas === view) notice = { error: text ? 'Couldn’t save a local copy of this label.' : 'Couldn’t clear the local copy.' }
                }
            },
            journal,
            committed(revision) {
                if (canvas !== view) return
                displayed = revision
                if (notice !== 'saving') notice = undefined
                status = 'saved'
                if (owner && active?.availability && !document.hidden && !view.preview) {
                    void owner.markHeldEdit(active.document, book).catch(() => {
                        if (canvas === view) status = 'Saved in this browser. Reopen the notebook when your tablet is online.'
                    })
                }
                nextPageProbe = 0
                // Start the conditional upload even if the previous directory
                // read is slow. The regular pass below confirms it or retries
                // from the durable outbox after checking the latest policy.
                if (owner && owner === library && session?.book === book && watchedBook === book &&
                    !branch && !document.hidden && navigator.onLine && !access.localOnly && access.current()) {
                    // With no conditional candidate, only the regular pass can send this save.
                    if (!book.main.hasFresh(revision)) return schedule(0, true)
                    const signal = AbortSignal.any([access.signal, AbortSignal.timeout(20_000)])
                    void owner.publishEditor(session, revision, signal).catch(() => {})
                }
                schedule(editWake, true)
            },
        }
        notice = undefined
        pendingText = typing = pendingShapes = false
        waitingForIdle = undefined
        verification = view.preview ? undefined : 'checking'
        nextPageProbe = 0
        canvas = view
        if (!retained) {
            recovered = []
            hiddenShapes = []
        }
        schedule(650)
    }

    // Retry the same document ID in the selected folder after a lost reply.
    // Only the unlocked view holds the selected File objects.
    let imports = $state.raw<ImportItem[]>([])
    let skippedImports = $state('')
    function finishImport() {
        imports = []
        error = skippedImports
        skippedImports = ''
    }
    function importFiles(files: FileList | null) {
        if (!files?.length || busy || imports.length || !access.current()) return
        imports = Array.from(files, file => ({ file, document: crypto.randomUUID(), parent: folder }))
        void resumeImport()
    }

    function drop(event: DragEvent) {
        if (settings || inTrash || access.localOnly || canvas || !library || !event.dataTransfer?.types.includes('Files')) return
        event.preventDefault()
        if (editing || syncDialog?.open || grid?.selecting() || busy) return
        const id = event.target instanceof Element && event.target.closest<HTMLElement>('[data-pdf]')?.dataset.pdf
        const item = id && entries.get(id)
        if (event.type === 'dragover') {
            fileTarget = id || ''
            return
        }
        fileTarget = ''
        const files = event.dataTransfer.files
        if (item && Array.from(files).some(file => /\.pdf$/i.test(file.name))) {
            if (files.length !== 1) {
                error = 'Choose one revised PDF, or drop the files outside the original to import them.'
                return
            }
            if (item.availability) return void showSync(item)
            background?.stop.abort()
            editing = { kind: 'revise', item, file: files[0]! }
        } else importFiles(files)
    }

    async function importOne(item: ImportItem) {
        const { file, document, parent } = item
        if (!navigator.onLine) throw Error()
        if (!/\.(pdf|epub|rm|rmdoc|jpe?g|png)$/i.test(file.name)) return 'Choose a PDF, EPUB, .rmdoc, .rm, JPEG or PNG.'
        const name = file.name.replace(/\.[^.]+$/, '').trim() || 'Imported'
        const pdf = /\.pdf$/i.test(file.name)
        const single = /\.rm$/i.test(file.name)
        const limit = single ? 32 : /\.(jpe?g|png)$/i.test(file.name) ? 20 : 128
        if (file.size > limit * 1024 * 1024) return 'This file exceeds the ' + limit + ' MiB limit.'
        try {
            if (pdf) {
                const info = await inspectPdf(file, access.signal)
                if (!access.current()) return
                if (!info) return 'Choose a readable PDF with up to 650 pages and no password.'
                await library!.importPdf(name, parent, document, file, info.count, info.landscape)
            } else if (single) await library!.importPage(name, parent, document, file)
            else {
                const { importFile } = await import('../import-file')
                if (access.current()) return await importFile(library!, item, name, access.signal)
            }
        } catch (cause) {
            if (cause instanceof Error && cause.name === 'BookImportError') return cause.message
            if (cause instanceof Error && ['Invalid PDF', 'Expected a standalone v6 page without linked images'].includes(cause.message))
                return cause.message
            throw cause
        }
    }

    // Preserve the editor save barrier. An initial grid click has no live
    // canvas and never needs to wait for an aborted background refresh.
    type Failure = string | ((code?: number) => string)
    async function run(work: () => Promise<true | void>, fallback: Failure = 'Couldn’t open this page.',
        options: { exit?: boolean; replace?: boolean; resume?: boolean; item?: Item; page?: string | undefined; branch?: string | undefined } = {}) {
        const { current, signal } = access
        if (!current() || busy || (excluded && !options.exit)) return
        busy = true
        const initial = options.item && !session
        retryOpen = undefined
        error = ''
        pageFiles = undefined
        saving = !!canvas && !canvas.preview
        try {
            background?.stop.abort()
            if (editor && saving) await editor.save()
            saving = false
            if (initial) background = undefined
            else await background?.task
            if (current()) return await work()
        } catch (cause) {
            if (!current()) return
            if (session && canvas && !canvas.preview && !saving && displayed !== session.book.editorTip()) closeBook()
            else if (library && !canvas) closeBook()
            if (initial && cause === cancelledOpen) return
            const code = (cause as { status?: number })?.status
            if (code === 423 && library && current() && !editing) {
                await library.refresh(AbortSignal.any([signal, AbortSignal.timeout(4_000)])).catch(() => {})
                if (!current()) return
                list()
                if (active?.availability) return void showSync(active)
                if (options.item && entries.get(options.item.document)?.availability)
                    return void showSync(options.item, options.page)
            }
            const reason = cause instanceof Error ? cause.message : undefined
            if (initial && options.item) retryOpen = { document: options.item.document, page: options.page, branch: options.branch }
            error = pageFiles ? 'Weft can’t open this page. You can download its files.'
                : code === 426 ? syncUpdate
                : code === 423 ? 'Open this item on your tablet while it’s online to sync it.'
                : initial && (cause as Error)?.name === 'TimeoutError' ? 'Opening this notebook took too long. Check your connection and try again.'
                : initial && reason === 'Could not load the editor.' ? reason
                : reason === 'Page link unavailable' ? 'This page is no longer available.'
                : saving ? 'Couldn’t save this page. Try again before leaving.'
                : (cause as { name?: string })?.name === 'QuotaExceededError' ? 'This browser is out of space. Free some space and try again.'
                : reason === 'Reconnect to open this document' ? 'Reconnect to open this document.'
                : reason === 'Missing PDF background' ? 'Open this document on your tablet and let it sync before you try again.'
                : reason === 'Could not display this PDF page' ? 'Couldn’t display this PDF page.'
                : cause === 'Unsupported notebook catalogue' ? 'The browser editor needs a v2 notebook. Open this document on your tablet.'
                : typeof fallback === 'string' ? fallback : fallback(code)
        } finally {
            busy = saving = false
            if ((options.resume || initial && canvas) && current()) {
                await tick()
                editor?.resumeInput()
            }
            if (library && !canvas) schedule(0)
            // Navigation can cancel the only local check for a committed
            // sibling edit. Recheck the live canvas, never a History view.
            else if (watchedBook && (initial || !navigator.onLine)) requestCheck(0)
            address(!options.replace)
        }
    }

    function resumeImport() {
        return run(async () => {
            status = ''
            try {
                while (imports.length && access.current()) {
                    const next = imports[0]!
                    const issue = await importOne(next)
                    if (!access.current()) return
                    imports = imports.slice(1)
                    if (issue) skippedImports += '“' + next.file.name + '” ' + issue + ' '
                }
                if (access.current()) finishImport()
            } finally {
                if (access.current()) list()
            }
        }, code => !navigator.onLine ? 'Reconnect to import. Keep this tab open to retry.'
            : code === 507 ? 'There isn’t enough storage for this import.'
            : 'Couldn’t confirm the import. Check the file and your connection before retrying.')
    }

    function recover(original: string) {
        return run(async () => {
            if (editing?.kind !== 'recover') return
            const { item, match } = editing
            const approved = match?.original === original ? match : undefined
            if (!approved) editing = { kind: 'recover', item }
            const result = await library!.recoverShapes(original, item.document, approved)
            if (!access.current()) return
            if (approved) {
                status = 'Copied editable shapes to “' + item.metadata.visibleName + '”.'
                dismiss()
            } else editing = { ...editing, match: { ...result, original } }
        }, code => {
            if (editing?.kind === 'recover' && (code === 409 || code === 422))
                editing = { kind: 'recover', item: editing.item }
            return code === 409 ? 'A file changed. Sync both files and check the pages again.'
                : code === 413 ? 'The pages are too large to compare. Each file can have up to 128 MiB of ink and shapes.'
                : code === 422 ? 'Use an unedited tablet copy. Each page must match once, including its background and photos. The original needs editable shapes.'
                : 'Couldn’t confirm the copy. Sync both files and try again.'
        })
    }

    function changeSync(id: string, enabled: boolean | 'request') {
        return run(async () => {
            syncError = ''
            const { signal, current } = access
            try {
                if (enabled === 'request') {
                    syncClose?.focus()
                    await library!.requestSync(id, AbortSignal.any([signal, AbortSignal.timeout(12000)]))
                } else await library!.setSync(id, enabled)
            } catch {
                if (enabled === 'request') {
                    if (current() && syncDialog?.open) syncError = 'Couldn’t confirm the request. Try again.'
                    return
                }
                await library?.refresh(signal).catch(() => {})
                if (current()) syncError = 'Couldn’t confirm the change. Check the selection and try again.'
            }
            if (current()) list()
        })
    }

    let terminal = $state.raw<ReturnType<typeof installer>>()
    let sent = $state<string>()
    let transferFailed = $state(false)
    onMount(() => { if (settings) terminal = installer() })

    function dismissInstaller() {
        forgetInstaller()
        terminal = undefined
    }

    function pairTablet(file?: File) {
        if (!accepted && ['https://api.weft.page', 'https://weft.page'].includes(access.scope.relay)) {
            requested = file
            terms?.showModal()
            return
        }
        return run(async () => {
            const { pair, current } = access
            if (file && (!library || file.size > 1 << 20)) throw Error()
            if (library) {
                if (await library.refresh()) list()
            } else await session!.book.pull()
            const paired = file ? await library!.reconnectTablet(await file.text(), pair)
                : library ? await library.pairTablet(pair) : session!.tabletProfile(await pair())
            if (!current()) return
            const data = JSON.stringify(paired)
            if (settings && terminal && !file) {
                try {
                    await sendProfile(terminal, data)
                    if (current()) sent = data
                    return
                } catch {
                    if (!current()) return
                    transferFailed = true
                } finally { dismissInstaller() }
            }
            profile = { name: file ? 'updated-tablet.json' : 'tablet.json', data }
        }, file ? 'Couldn’t reconnect. Choose the last profile installed on this tablet and check your connection.'
            : 'Couldn’t create the tablet profile.')
    }

    function originalFile(item: Item) {
        const kind = item.kind === 'epub' ? 'epub' : 'pdf'
        return run(async () => {
            const { book } = await library!.open(item.document, { pdf: mode() })
            try {
                const source = await book.read(book.editorTip(), kind)
                if (!source) throw Error()
                const name = item.metadata.visibleName
                const type = kind === 'epub' ? 'application/epub+zip' : 'application/pdf'
                download(name.toLowerCase().endsWith('.' + kind) ? name : name + '.' + kind, new Blob([source as BlobPart], { type }))
            } finally { book.close() }
        }, 'Couldn’t download the original ' + kind.toUpperCase() + '.')
    }

    function directory(change: (library: Library) => Promise<unknown>, failure: Failure) {
        return run(async () => {
            try {
                await change(library!)
            } finally {
                // The directory may have advanced even if opening the page failed.
                if (access.current()) list()
            }
            if (!access.current()) return
            if (editing) dismiss()
            status = ''
            return true as const
        }, failure, { resume: !!canvas })
    }

    function create(kind: 'notebook' | 'folder', name: string, document: string) {
        return directory(lib => lib.createItem(kind, name, folder, document), code => code === 507
            ? 'There isn’t enough storage to create this ' + kind + '.'
            : 'Couldn’t confirm the new ' + kind + '. Try again.')
    }

    async function duplicate(item: Item, name: string, id: string) {
        const saved = await directory(lib => lib.duplicateItem(item.document, item.listingRevision, name, id), code =>
            code === 409 ? 'The original changed or has unsynced edits. Finish syncing and reopen its menu.'
            : code === 413 ? 'This file is too large to duplicate.'
            : code === 422 ? 'Weft couldn’t copy all the pages and attachments. Open the original on your tablet and let it sync.'
            : code === 507 ? 'There isn’t enough storage for this copy.'
            : 'Couldn’t confirm the copy. Check your connection and try again.')
        if (saved) status = 'Created “' + name + '”.'
    }

    async function trashFolder(item: Item) {
        if (busy || !access.current()) return
        const name = item.metadata.visibleName
        if (!confirm('Move “' + name + '” and its contents to Weft Trash? You can restore them here. To delete the originals, use your tablet.')) return
        trashing = item
        status = ''
        try {
            const moved = await directory(async lib => {
                try {
                    await lib.trashFolder(item.document, item.listingRevision)
                } catch (cause) {
                    // A lost reply can follow a successful write. Reconcile
                    // once, without submitting another move or restoring a snapshot.
                    if (!access.current()) throw cause
                    await lib.refresh(AbortSignal.any([access.signal, AbortSignal.timeout(4000)])).catch(() => {})
                    if (!access.current() || !lib.list().some(i => i.document === item.document && i.trashed && !i.excluded)) throw cause
                }
            }, code => code === 409 || code === 412
                ? 'This folder changed. Refresh the library and try again.'
                : 'Couldn’t confirm the move. Check Trash before trying again.')
            if (moved && access.current()) {
                if (trash.has(item.document)) status = '“' + name + '” is in Trash.'
                else error = 'This folder changed. Check its current location before trying again.'
            }
        } finally { trashing = undefined }
    }

    function update(item: Item, patch: Parameters<Library['updateItem']>[2]) {
        return directory(lib => lib.updateItem(item.document, item.listingRevision, patch), code => code === 409
            ? 'This item changed. Reopen the menu to try again.'
            : 'Couldn’t save this change. Check your connection and try again.')
    }

    async function move(items: Item[], parent: string) {
        if (busy || !access.current()) return
        if (!connected) {
            error = 'Reconnect to move these items.'
            return
        }
        const destination = () => parent ? entries.get(parent)?.metadata.visibleName ?? 'the destination' : 'Library'
        const countLabel = (n: number) => n + (n === 1 ? ' item' : ' items')
        status = ''
        filing = `Moving ${countLabel(items.length)} to ${destination()}…`
        const moved = await directory(lib => lib.moveItems(items, items[0]!.metadata.parent, parent), code => code === 413
            ? items.filter(item => item.kind !== 'folder').length > 127 ? 'Move up to 127 files at a time.'
                : 'That selection is too large to move at once. Select fewer items.'
            : code === 409 ? 'The selection changed. Close this dialog and select the items again.'
            : 'Couldn’t confirm the move. Check the folder before trying again.').finally(() => { filing = '' })
        if (moved) {
            const count = items.filter(item => entries.get(item.document)?.metadata.parent === parent).length
            const name = destination()
            if (count === items.length) status = `Moved ${countLabel(count)} to ${name}.`
            else error = `Only ${count} of ${items.length} items are in ${name}. Check the Library before retrying.`
        }
        return moved
    }

    function changePage(action: { page: string; name: string; previous: string | undefined } | { template: string }) {
        return run(async () => {
            if ('page' in action && action.previous !== names[action.page]) throw Error('Page name changed')
            const book = session!.book
            const revision = 'template' in action
                ? await book.setTemplate(displayed, pages[index]!, action.template)
                : await book.renamePage(displayed, action.page, action.name)
            if (!access.current()) return
            const idle = editor?.idleNotebook()
            if (idle) {
                idle.refreshJournal(displayed, { revision, doc: idle.document, overlay: idle.currentOverlay })
                displayed = revision
                if ('template' in action) canvas?.templates?.changed?.(action.template)
                else names = { ...names, [action.page]: action.name }
            } else await readPage()
            status = 'saved'
            schedule(650)
        }, 'template' in action ? 'Couldn’t change this page template.' : 'Couldn’t save this page name. Check the page and try again.', { resume: true })
    }

    async function branchManager() {
        if (branches) return branches
        const book = session!.book
        const [{ Branches }, log] = await Promise.all([import('../../../../../device/revisions/branches'), book.branchLog()])
        if (!access.current() || session?.book !== book) throw Error('Page closed')
        return branches ??= new Branches(log)
    }

    async function openBranch(id?: string) {
        if (id === branch?.id) return
        if (inspecting) throw Error('Page link unavailable')
        const manager = await branchManager()
        const book = session!.book
        await manager.switch(id, mode() === 'local')
        const selected = id && (await manager.list(true)).find(row => row.id === id)
        if (book !== session?.book || !access.current()) throw Error('Page closed')
        branch = selected || undefined
        pdf.close()
    }

    // Opening a page records a visit. The relay can commit it before a
    // foreground command cancels the response. Finish that directory
    // change before pinning a history selection or switching writers.
    async function currentDirectory(book: Session['book'], signal: AbortSignal) {
        const open = library
        if (!open || mode() === 'local') return true
        const changed = await open.refreshPendingDirectory(signal)
        if (!access.current() || library !== open || session?.book !== book) return false
        if (!changed) return true
        list()
        return !!active && !active.availability
    }

    // The same foreground barrier saves canvas input and waits for any
    // in-flight exchange before a selection is pinned or a writer changes.
    async function performBranch(work: (manager: Branches) => Promise<void>) {
        connected = navigator.onLine
        let complete = false, failure: unknown
        await run(async () => {
            const book = session!.book
            if (!await currentDirectory(book, access.signal)) return
            const manager = await branchManager()
            try { await work(manager) } catch (cause) { failure = cause }
            if (!access.current() || session?.book !== book) return
            const switched = manager.current !== branch?.id
            try {
                branch = manager.current ? (await manager.list(true)).find(row => row.id === manager.current) : undefined
                if (manager.current && !branch) throw Error('Page link unavailable')
                if (switched || !preview && book.editorTip() !== displayed) {
                    if (switched) pdf.close()
                    status = ''
                    await readPage()
                }
            } catch (cause) {
                if (switched) closeBook()
                throw cause
            }
            complete = true
        })
        if (failure) throw failure
        if (!complete) throw Error('Could not change branches')
    }

    function visit(item: Item, page?: string, branchId?: string) {
        if (item.kind === 'folder') return enter(item.document)
        folder = here(item)
        if (item.availability) return showSync(item, page)
        const timing = !session ? startTiming('open') : undefined
        if (!warmed) warmEditor()
        return run(async () => {
            if (session) {
                await openBranch(branchId)
                return readPage(page)
            }
            const stop = new AbortController()
            const signal = AbortSignal.any([stop.signal, journal.signal, access.signal])
            let ready!: () => void
            const painted = new Promise<void>(resolve => { ready = resolve })
            opening = { name: item.metadata.visibleName, signal, ready, stop }
            const paper = item.kind === 'pdf' || item.kind === 'epub'
            if (paper && !branchId) pdf.prepare()
            const load = async (progress: () => void, replay: ReplayProgress) => {
                const open = (source: ReturnType<typeof mode>) =>
                    library!.open(item.document, paper ? { pdf: source } : source, stop.signal, replay)
                const local = async () => {
                    const saved = await open('local')
                    if (!page) return saved
                    try {
                        const pages = await saved.book.pages(saved.book.editorTip())
                        if (!pages.includes(page)) throw Error('Page needs a refresh')
                        return saved
                    } catch (cause) { saved.book.close(); throw cause }
                }
                const opened = item.trashed ? await library!.previewTrash(item.document, mode(), stop.signal, replay)
                    : mode() === 'local' ? await open('local')
                    : await local().catch(() => {
                        signal.throwIfAborted()
                        return open(mode())
                    })
                if (signal.aborted || !access.current()) return opened.book.close()
                inspecting = !!item.trashed
                session = opened
                timing?.end('openNotebook')
                progress()
                await openBranch(branchId)
                signal.throwIfAborted()
                if (branchId) progress()
                await readPage(page, undefined, undefined, progress)
                progress()
                await painted
            }
            try {
                await openNotebookWithDeadline(stop, signal, load)
                timing?.finish('ready', 'openEditor')
            }
            catch (cause) {
                timing?.finish(signal.aborted && signal.reason?.name !== 'TimeoutError' ? 'cancelled' : 'failed', 'finish')
                closeBook()
                throw cause
            } finally { opening = undefined }
            // The first paint must also have won the deadline and cancellation race.
            viewed()
        }, () => mode() === 'local' ? 'Reconnect to open notes that aren’t on this device.'
            : 'Couldn’t open this notebook. Check your connection and the notebook format.', { item, page, branch: branchId })
    }

    function jump(to: 'add' | 'remove' | number) {
        if (typeof to === 'number') return run(() => readPage(to))
        if (to === 'remove' && (pages.length < 2 || !confirm('Remove page ' + (index + 1) + ' from this notebook?'))) return
        return run(async () => {
            const order = pages.slice()
            const adding = to === 'add'
            const id = adding ? crypto.randomUUID() : pages[index]!
            if (adding) order.splice(index + 1, 0, id)
            else order.splice(index, 1)
            await session!.book.saveOrder(displayed, order, adding ? { add: id } : { retire: id })
            if (!access.current()) return
            canvas = undefined
            status = 'saved'
            await readPage(adding ? index + 1 : Math.min(index, order.length - 1))
        }, () => canvas ? 'Couldn’t save the page list.' : 'Page list saved. Reopen the notebook.', { replace: to === 'remove' })
    }

    function leavePage() {
        return run(async () => {
            clearTimeout(timer)
            // A wakeup can be due already. Its cancelled handle must not
            // suppress the Library poll or edits made after reopening.
            timer = undefined
            if (!library) {
                canvas = undefined
                pdf.close()
                return
            }
            status = ''
            if (excluded) status = 'Sync is off for this notebook.'
            else if (!inspecting && mode() === 'local') waiting = await session!.book.pending().then(rows => rows.length > 0, () => true)
            // editor.save() already committed the exact outbox. Let the
            // Library poll deliver it without showing an inert grid first.
            closeBook()
            if (access.current()) list()
        }, undefined, { exit: true })
    }

    function sync() {
        // Preserve the editor's save barrier, then let its regular policy
        // check run without locking the canvas or blocking navigation.
        // A download already in progress can finish before that check.
        if (watchedBook && background?.pass?.receiving) return requestCheck(0)
        return run(async () => {
            if (canvas) {
                if (watchedBook) requestCheck(0)
                return
            }
            const signal = AbortSignal.timeout(12_000)
            const held = await session!.book.syncEditor(undefined, signal)
            if (access.current()) status = syncStatus(held)
        }, 'Couldn’t finish syncing. Try again.', { resume: true })
    }

    function history(action: 'restore' | 'preview') {
        return run(async () => {
            const { book } = session!
            const page = pages[index]!
            const restore = action === 'restore'
            if (restore) {
                if (preview?.original) return
                const parent = preview!.parent
                try { await book.restorePage(page, parent, displayed) }
                catch (cause) {
                    if (cause instanceof Error && cause.message === unsafeRestoreText) {
                        if (access.current()) error = 'The tablet would misread some characters. This version is still available in History.'
                        return
                    }
                    const live = editor?.idleNotebook()
                    if (access.current() && retained?.page === page && live?.localRevision === retained.revision &&
                        await reachesRestoreLimit(cause, book, parent, live.localRevision,
                            live.document.rootTextBlock?.textItems, canvas?.journal.doc.rootTextBlock?.textItems)) {
                        if (access.current()) error = 'Restoring this version would reach the page’s text limit. Your saved versions are still in History.'
                        return
                    }
                    throw cause
                }
            }
            const signal = AbortSignal.any([access.signal, AbortSignal.timeout(12_000)])
            if (!restore && !await currentDirectory(book, signal)) return
            const held = !restore && mode() === 'local' ? null : await book.syncEditor(undefined, signal)
            if (!access.current()) return
            if (restore) await readPage()
            else {
                const history = await book.editorHistory(page, held ?? [], undefined, held === null ? 'local' : 'online')
                const origin = !branch && library ? await library.originalHistory(session!.document, book, history.parent, page) : undefined
                if (access.current()) await readPage(undefined, { ...history, origin })
            }
            if (held) status = syncStatus(held)
        }, action === 'restore' ? 'Couldn’t confirm the restore. Go back and sync to see the latest version.'
            : 'Couldn’t load history. Sync changes and try again.')
    }

    function originalHistory() {
        return run(async () => {
            const origin = preview?.origin
            if (!origin || !library || originalPaused || active?.availability) return
            const original = await origin.open(mode())
            try {
                // A copy of a copy can have another original. Read only its
                // local link until the owner asks to go one generation back.
                const earlier = await library.originalHistory(original.document, original.book, original.history.parent, original.page)
                if (access.current()) await readPage(index, { ...original.history, origin: earlier, original })
            } finally {
                if (preview?.original !== original) original.book.close()
            }
        }, 'Couldn’t load the original’s history. Make sure the original is available and synced.')
    }

    function leaveHistory() {
        return run(async () => {
            const book = session!.book
            if (!retained || retained.page !== pages[index] || retained.revision !== book.editorTip() || book.editorUpdate()) {
                return readPage()
            }
            canvas = retained.canvas
            preview?.original?.book.close()
            displayed = retained.revision
            preview = retained = undefined
            requestCheck(0)
        }, 'Couldn’t reopen this page.', { exit: true, resume: true })
    }

    async function forgetText() {
        if (!confirm('Delete unsaved text for this page from this browser?')) return
        const copies = recovered
        try {
            await Promise.all(copies.map(copy => copy.remove()))
            if (copies === recovered) recovered = []
        } catch {
            if (copies === recovered) notice = { error: 'Couldn’t remove the local copy.' }
        }
    }

    function download(name: string, contents: string | Blob) {
        if (!access.current()) return
        const link = document.createElement('a')
        link.href = URL.createObjectURL(typeof contents === 'string' ? new Blob([contents], { type: 'application/octet-stream' }) : contents)
        link.download = name
        link.click()
        setTimeout(() => URL.revokeObjectURL(link.href), 1000)
    }
</script>

{#snippet pageError()}
    {error}
    {#if pageFiles}
        {@const { page, ink, shapes } = pageFiles}
        {#if ink}<button class="wf-link" onclick={() => download(page + '.rm', ink)}>Download .rm</button>{/if}
        {#if shapes}<button class="wf-link" onclick={() => download(page + '.json', shapes)}>Download shapes</button>{/if}
    {/if}
{/snippet}

{#snippet actions(item: Item, select: () => void)}
    <DropdownMenu.Root>
        {#if !access.localOnly && !item.availability}
            <DropdownMenu.Trigger class="wf-library-card-menu-button" disabled={busy}
                id={`library-card-actions-${item.document}`} aria-label={`Actions for ${item.metadata.visibleName}`}>
                <ChevronDown size={16} aria-hidden="true" />
            </DropdownMenu.Trigger>
        {/if}
        <DropdownMenu.Portal>
            <DropdownMenu.Content class="wf-library-card-menu" align="end" sideOffset={1}>
                {#if item.kind === 'pdf'}
                    <DropdownMenu.Item onSelect={() => {
                        background?.stop.abort()
                        editing = { kind: 'revise', item }
                    }}>
                        <FileText size={16} /> Revise PDF
                    </DropdownMenu.Item>
                {/if}
                {#if item.kind === 'pdf' || item.kind === 'epub'}
                    <DropdownMenu.Item onSelect={() => void originalFile(item)}>
                        <Download size={16} /> Download original {item.kind.toUpperCase()}
                    </DropdownMenu.Item>
                {/if}
                {#if item.kind === 'notebook' || item.kind === 'pdf' || item.kind === 'epub'}
                    <DropdownMenu.Item disabled={!connected || !!imports.length} onSelect={() => { error = ''; editing = { kind: 'duplicate', item } }}>
                        <Copy size={16} /> Duplicate
                    </DropdownMenu.Item>
                    <DropdownMenu.Item disabled={!connected || !!imports.length} onSelect={() => { error = ''; editing = { kind: 'recover', item } }}>
                        <Shapes size={16} /> Recover shapes
                    </DropdownMenu.Item>
                {/if}
                <DropdownMenu.Item disabled={!connected || !!imports.length} onSelect={select}>
                    <SquareCheck size={16} aria-hidden="true" /> Select items
                </DropdownMenu.Item>
                <DropdownMenu.Item onSelect={() => { error = ''; editing = { kind: 'rename', item } }}>
                    <Pencil size={16} /> Rename
                </DropdownMenu.Item>
                <DropdownMenu.Item disabled={!connected || !!imports.length} onSelect={() => { error = ''; editing = { kind: 'move', item } }}>
                    <FolderInput size={16} /> Move
                </DropdownMenu.Item>
                <DropdownMenu.Item onSelect={() => void update(item, { pinned: !item.metadata.pinned })}>
                    {#if item.metadata.pinned}<PinOff size={16} /> Unpin{:else}<Pin size={16} /> Pin{/if}
                </DropdownMenu.Item>
                {#if item.kind === 'folder'}
                    <DropdownMenu.Item disabled={!connected || !!imports.length} onSelect={() => void trashFolder(item)}>
                        <Trash2 size={16} /> Move to Trash
                    </DropdownMenu.Item>
                {/if}
            </DropdownMenu.Content>
        </DropdownMenu.Portal>
    </DropdownMenu.Root>
{/snippet}

{#snippet restoreAction(item: Item)}
    {#if item.restoreRevision && !access.localOnly}
        <button class="wf-library-tool" aria-label={'Restore ' + item.metadata.visibleName} data-tooltip="Restore"
            disabled={busy || !connected}
            onclick={() => directory(lib => lib.restoreItem(item.document, item.restoreRevision!), 'Couldn’t restore this item. Refresh Trash and try again.')}>
            <ArchiveRestore size={16} aria-hidden="true" />
        </button>
    {/if}
{/snippet}

<svelte:window onhashchange={() => { pendingLink = true; opening?.stop.abort(cancelledOpen) }}
    onpointerupcapture={releaseHeader} onpointercancelcapture={releaseHeader} onblur={() => releaseHeader()}
    onfocus={wake} onpageshow={wake} onpagehide={() => visiblePage = false}
    ononline={wake} onoffline={() => { connected = false; hint() }}
    ondragover={drop} ondrop={drop} ondragleave={e => { if (!e.relatedTarget) fileTarget = '' }} />
<svelte:document onvisibilitychange={wake} />

{#if !canvas}
    <SiteHeader account={access.localOnly ? { offline: true } : { identity: settings ? null : identity, leave, offline: !connected }} />
{/if}

<dialog bind:this={syncDialog} class="wf-library wf-dialog wf-library-dialog text-sm" aria-labelledby="sync-title"
    onclose={() => { if (!syncDialog?.open) { subject = undefined; syncError = '' } }}>
    {#if selected?.availability === 'tablet'}
        <img class="mx-auto mb-4 mt-1" width="184" height="78" src={syncPaused} alt="" />
    {/if}
    <h3 id="sync-title" class="wrap-anywhere">{subject ? selected?.metadata.visibleName ?? subject.metadata.visibleName : 'Storage & sync'}</h3>
    <div role="status">
        {#if !subject}
            {#if settings && account}
                <SyncSelection items={selection.filter(item => !item.trashed)} {usage} disabled={busy || !connected}
                    set={changeSync} />
                {#each selection.filter(item => item.excluded && item.restoreRevision) as item (item.document)}
                    <div class="flex items-center justify-between gap-3 pt-3">
                        <span class="wrap-anywhere">{item.metadata.visibleName} · In Trash, sync paused</span>
                        {@render restoreAction(item)}
                    </div>
                {/each}
            {/if}
        {:else if !selected}
            <p>This item is no longer in your library.</p>
        {:else if !selected.availability}
            <p>{canvas ? 'Sync has resumed.' : 'Ready to open.'}</p>
        {:else if selected.trashed && (!connected || access.localOnly)}
            <p>Reconnect to Weft to request the last synced copy.</p>
        {:else if selected.trashed && selected.availability === 'tablet'}
            <p>Weft can retrieve the last synced copy when your tablet connects. If this {kind} never synced, restore it on your tablet first.</p>
        {:else if !connected || access.localOnly}
            <p>Open this {kind} on your tablet while it’s online. To request it here, reconnect to Weft.</p>
        {:else if selected.availability === 'requested'}
            <p>Sync will start when your tablet comes online.</p>
        {:else if selected.availability === 'returning'}
            <p>Syncing this {kind}.</p>
        {:else}
            <p>Open this {kind} on your tablet or request it here.</p>
        {/if}
        {#if policy?.free && !subject}
            <p class="mt-2 text-(--library-muted)">Weft Free syncs files for 50 days after you last open them. Older files can stop syncing sooner if you reach {allowance}.</p>
        {:else if policy?.free && selected && !selected.trashed && !canvas}
            <p class="mt-2 text-(--library-muted)">Once it’s ready, open it within five minutes to start another 50 days of sync.</p>
        {/if}
        {#if limited && connected && !access.localOnly && (!selected || selected.availability)}<p class="mt-3">{limited}</p>{/if}
    </div>
    {#if syncError && (!subject || selected?.availability === 'tablet') && connected && !access.localOnly}
        <p class="mt-2" role="alert">{syncError}</p>
    {/if}
    <div class="wf-dialog-actions items-center">
        {#if policy?.free && (!selected || selected.availability)}
            <a class="wf-link mr-auto max-[440px]:mb-1 max-[440px]:w-full" href="/docs/library#free-sync" target="_blank" rel="noopener">How Free sync works</a>
        {/if}
        <button bind:this={syncClose} class="wf-dialog-button" onclick={() => syncDialog?.close()}>Close</button>
        {#if !canvas && selected && !selected.availability}
            <button class="wf-dialog-button wf-library-dialog-primary" disabled={busy}
                onclick={() => { syncDialog?.close(); void visit(selected!, syncPage) }}>Open</button>
        {:else if selected?.availability === 'tablet' && connected && !access.localOnly}
            <button class="wf-dialog-button wf-library-dialog-primary" disabled={busy}
                onclick={() => void changeSync(selected!.document, 'request')}>{busy ? 'Requesting…' : 'Request sync'}</button>
        {/if}
    </div>
    {#if policy?.free && (!subject || selected?.availability === 'tablet')}
        <a class="plus-plan" href={access.scope.clerkAccount ? '/settings#weft-plus' : '/#pricing'} target="_blank" rel="noopener">
            <span class="flex items-center gap-1 font-semibold">Weft+ <ArrowUpRight size={15} aria-hidden="true" /></span>
            <span>Sync your whole library with more space and no 50-day limit.</span>
            <span class="text-xs text-(--library-muted)">US$5.99/month or US$59.99/year</span>
        </a>
    {/if}
</dialog>

{#if trashing}
    <p class="open-status text-sm" role="status">Moving “{trashing.metadata.visibleName}” to Trash…</p>
{:else if filing && !editing && !grid?.inDialog()}
    <p class="open-status text-sm" role="status">{filing}</p>
{:else if opening}
    <p class="open-status z-[1000]! text-sm" role="status">Opening {opening.name}…
        <button class="wf-link ml-2" onclick={() => opening?.stop.abort(cancelledOpen)}>Cancel</button>
    </p>
{/if}

{#if canvas && session}
    <div class="wf-notebook fixed inset-0 z-[500] bg-gray-0 max-sm:[--wf-dock-width:48px]!" style:--wf-dock-width={canvas.templates ? '90px' : '48px'}>
        <header class="wf-notebook-header max-sm:gap-0!" aria-label="Encrypted notebook"
            onpointerdowncapture={event => { if (event.button === 0) headerPointers.add(event.pointerId) }}>
            <span bind:this={menuTarget} inert={excluded || archivedBranch} class="wf-header-menu"></span>
            {#if library && !inspecting && !excluded && !active?.availability &&
                (branchDialog || !preview || !branch && preview.position >= 0 && !preview.original && !preview.pending &&
                    !preview.selected && !preview.separate.includes(displayed))}
                <BranchPanel current={branch} {displayed} pages={preview?.sheets ?? pages} index={preview?.position ?? index}
                    paper={canvas?.journal.source?.docType}
                    disabled={busy} local={access.localOnly || !connected}
                    version={preview ? displayed : undefined} relay={access.scope.relay}
                    templates={() => library!.templates()} perform={performBranch}
                    changed={open => { branchDialog = open; if (!open) schedule(0) }} />
            {/if}
            {#if busy && !saving}
                <span class="text-xs text-gray-7" role="status">Working…</span>
            {:else if inspecting}
                <button class="wf-editor-icon" onclick={() => leavePage()} aria-label="Close" data-tooltip="Back to Trash">
                    <ArrowLeft size={18} aria-hidden="true" />
                </button>
                <NotebookHeader {pages} {names} {index} {title} {pageBase} busy={busy || excluded} notebook={false} {jump} />
                <span class="text-xs text-gray-7">Trash · Read only</span>
            {:else if preview}
                {@const choice = preview.selected ? displayed + '/' + preview.selected.page : displayed}
                <button class="wf-path-button shrink-0" disabled={busy} onclick={leaveHistory}>Back</button>
                <select class="min-w-0 bg-transparent" aria-label="Page version" disabled={busy || excluded || originalPaused} value={choice}
                    onchange={event => {
                        const next = event.currentTarget.selectedIndex
                        const earlier = event.currentTarget.value === 'earlier'
                        event.currentTarget.value = choice
                        if (originalPaused) return
                        const history = preview!
                        if (earlier && history.earlier) {
                            try {
                                const older = { ...history, ...history.earlier() }
                                const first = older.versions[history.versions.length]
                                if (first) void run(() => readPage(index, older, first))
                                else preview = older
                            }
                            catch { error = 'Couldn’t load earlier versions. Reopen History to try again.' }
                            return
                        }
                        const version = [...history.versions, ...history.separate, ...history.removed][next]
                        void run(() => readPage(index, history, version))
                    }}>
                    {#each preview.groups as group}
                        <optgroup label={historyLabel(group)}>
                            {#each group.versions as id, offset}
                                {@const i = group.start + offset}
                                {@const source = preview.sources[i]}
                                {@const from = source ? preview.versions.indexOf(source) : -1}
                                {@const label = preview.earlier ? i + (i === 1 ? ' save earlier' : ' saves earlier') : 'Version ' + (preview.versions.length - i)}
                                <option value={id}>
                                    {i === 0 ? preview.original ? 'When copied' : 'Current version' : label}{source ? ' · Restored' : ''}{from < 0 || preview.earlier ? '' : ' from version ' + (preview.versions.length - from)}
                                </option>
                            {/each}
                        </optgroup>
                    {/each}
                    {#each preview.separate as id, i}
                        <option value={id}>Saved separately{preview.separate.length > 1 ? ' ' + (i + 1) : ''}</option>
                    {/each}
                    {#each preview.removed as copy}
                        <option value={copy.revision + '/' + copy.page}>Saved separately · Removed page {copy.number}</option>
                    {/each}
                    {#if preview.earlier}<option value="earlier">Show earlier versions…</option>{/if}
                </select>
                {#if preview.origin && !preview.selected && !excluded && !originalPaused && !active?.availability}
                    {@const parent = entries.get(preview.origin.document)}
                    {@const label = preview.original ? 'Earlier history' : 'Original history'}
                    <button class="wf-path-button shrink-0 max-sm:px-1!" aria-label={label} disabled={busy || !parent || !!parent.availability}
                        title={!parent || parent.availability ? 'Sync the original to view its history' : parent.metadata.visibleName}
                        onclick={originalHistory}>
                        <span class="max-sm:hidden">{label}</span><span class="sm:hidden">{preview.original ? 'Earlier' : 'Original'}</span>
                    </button>
                {/if}
                {#if excluded}
                    <span class="text-xs">Sync is off in Settings.</span>
                {:else if originalPaused}
                    <span class="text-xs">The original is unavailable.</span>
                {:else if preview.original}
                    <span class="text-xs text-gray-7" title={entries.get(preview.original.document)?.metadata.visibleName}>Original · Read only</span>
                {:else if preview.selected || preview.pending || preview.separate.includes(displayed)}
                    <span class="ml-2 shrink-0 text-xs text-gray-7">Read only</span>
                {:else if displayed !== preview.versions[0] && !preview.matchesCurrent(displayed)}
                    {#if !preview.matchesPaper(canvas.journal.source)}
                        <span class="text-xs">This version uses a different page background.</span>
                    {:else if access.localOnly || !connected}
                        <span class="text-xs">Reconnect to restore this version.</span>
                    {:else if navigator.locks}
                        <button class="wf-path-button shrink-0 text-blue" disabled={busy} onclick={() => history('restore')}>Restore</button>
                    {:else}
                        <span class="text-xs">This browser can only preview versions.</span>
                    {/if}
                {/if}
            {:else}
                <button class="wf-editor-icon" disabled={busy} onclick={() => leavePage()} aria-label="Close" data-tooltip="Back to Library">
                    <ArrowLeft size={18} aria-hidden="true" />
                </button>
                <NotebookHeader bind:this={header} {pageBase} {renameTitle} {pages} {names} {index} title={active?.metadata.visibleName ?? title} busy={busy || excluded || archivedBranch} notebook={!canvas.journal.source}
                    {jump} rename={(page, name, previous) => changePage({ page, name, previous })} />
                <button class="wf-path-button compact" disabled={busy || excluded || archivedBranch} onclick={() => history('preview')} aria-label="History">
                    <History size={18} aria-hidden="true" class="sm:hidden" /><span class="max-sm:hidden">History</span>
                </button>
                {#if active?.availability}
                    <button class="wf-path-button compact gap-1" disabled={busy} onclick={() => showSync(active)} aria-label={syncLabel(active)}>
                        {#if active.availability === 'tablet'}<CloudOff size={18} aria-hidden="true" />
                        {:else}<Cloud size={18} aria-hidden="true" />{/if}
                        <span class="max-sm:sr-only">{syncLabel(active)}</span>
                    </button>
                {:else if !access.localOnly && !excluded}
                    <button class="wf-path-button compact" disabled={busy} onclick={() => sync()} aria-label="Sync"
                        title="Weft syncs automatically. Check for updates now.">
                        <Cloud size={18} aria-hidden="true" />
                    </button>
                {/if}
                <span class="max-sm:fixed max-sm:left-3 max-sm:top-14 text-xs text-gray-7" aria-live="polite">
                    {#if hiddenShapes.length}
                        <button class="wf-link mr-2" title="Download shapes this editor can’t display" aria-label="Download hidden shapes"
                            onclick={() => download(pages[index] + '.json', JSON.stringify({ shapes: hiddenShapes }))}>
                            {hiddenShapes.length === 1 ? '1 hidden shape' : hiddenShapes.length + ' hidden shapes'}
                        </button>
                    {/if}
                    {#if recovered.length}
                        <button class="wf-link" onclick={() => download('unsaved-text.txt', recovered.map(c => c.text).join('\n\n'))}>Download unsaved text</button>
                        <button class="wf-link mx-2" onclick={forgetText}>Delete</button>
                    {/if}
                    {error ? '' : pendingText ? notice && notice !== 'saving' ? notice.error : 'This label hasn’t saved yet. Keep the page open.'
                        : typing ? 'Finish editing to save text.'
                        : excluded && trash.has(session.document) ? 'Moved to Trash. Unsynced edits stay in this browser.'
                        : excluded ? 'Sync is off. Edits stay in this browser.'
                        : notice === 'saving' ? 'Saving…' : notice?.error || (canvas?.photos?.missing ? 'Couldn’t load an image.'
                            : access.localOnly && status !== 'saved' ? 'Editing offline.'
                            : needsUpdate ? syncUpdate
                            : active?.availability && status === 'synced' ? '' : message)}
                    {#if active?.availability && !typing && !pendingText && !error && !notice}
                        <span class="sm:hidden bg-gray-0">{syncLabel(active)}</span>
                    {/if}
                </span>
            {/if}
        </header>
        {#if (excluded || archivedBranch) && !preview && !inspecting}
            <!-- Keep a rejected draft accessible inside this unlocked account,
                 outside the inert canvas. Dialogs still take precedence. -->
            <div bind:this={draftTarget} inert={busy || branchDialog} translate="no" spellcheck="false"></div>
        {/if}
        <div inert={busy || excluded || archivedBranch || branchDialog} translate="no" spellcheck="false" {...{ autocorrect: 'off', writingsuggestions: 'false' }} autocapitalize="off">
            {#if retained || !preview}
                {@const live = retained?.canvas ?? canvas}
                <div hidden={!!retained} inert={!!retained}>
                    {#key live}
                        <Editor bind:this={editor} docId={session.document} pageId={retained?.page ?? pages[index]!}
                            failed={message => void failedEditor(live, message)}
                            notebook={live} suspended={!!retained || branchDialog || archivedBranch || excluded}
                            {draftTarget} menuTarget={retained ? undefined : menuTarget} />
                    {/key}
                </div>
            {/if}
            {#if preview && !originalPaused}
                {#key canvas}
                    <Editor docId={session.document} pageId={preview.selected?.page ?? pages[index]!} notebook={canvas} />
                {/key}
            {/if}
        </div>
        {#if error}<p role="alert" class="fixed top-14 left-3 z-[500] bg-gray-0 p-2 text-sm text-red">{@render pageError()}</p>{/if}
    </div>
{/if}
{#if managing && library}
    <section class="wf-library wf-content-column text-sm">
        <LibraryKeys {library} account={account!} {download} current={access.signedIn}
            reconnect={async file => {
                managing = false
                await tick()
                await pairTablet(file)
            }}
            recover={() => {
                managing = false
                recovering = true
                library?.close()
                library = undefined
            }}
            changed={next => { library = next; list() }}
            done={() => { managing = false; list(); schedule(0) }} />
    </section>
{:else if !canvas}
    <section class="wf-library text-sm" class:wf-content-column={settings || !library || !!profile}
        class:entry={!library && !session}>
        <dialog bind:this={terms} class="wf-dialog wf-library-dialog" aria-labelledby="terms-title"
            onclose={() => { requested = undefined; schedule() }}>
            <h3 id="terms-title">Hosted Weft</h3>
            <p class="my-4">
                <a href="/terms" target="_blank" rel="noopener" class="wf-link">Read the Hosted Terms</a> ·
                <a href="/privacy" target="_blank" rel="noopener" class="wf-link">Privacy Notice</a>
            </p>
            <form onsubmit={event => {
                event.preventDefault()
                accepted = true
                void pairTablet(requested)
                terms?.close()
            }}>
                <label><input type="checkbox" required /> I agree to the Hosted Terms.</label>
                <div class="wf-dialog-actions">
                    <button class="wf-dialog-button" type="button" onclick={() => terms?.close()}>Cancel</button>
                    <button class="wf-dialog-button wf-library-dialog-primary" type="submit">Continue</button>
                </div>
            </form>
        </dialog>
        <div class="wf-library-toolbar" class:library-root={library && !settings && !session && !folder}>
            <nav class="wf-library-heading" aria-label="Folder path">
                {#if library && !settings}
                    {#if path.length}
                        <button class={path.length === 1 ? 'wf-library-tool' : 'wf-library-ancestor'} aria-label="Back to Library"
                            disabled={busy} onclick={() => enter('')}>
                            {#if path.length === 1}<ArrowLeft size={18} aria-hidden="true" />{:else}Library{/if}
                        </button>
                        {#each path.slice(0, -1) as part}
                            <ChevronRight size={17} strokeWidth={1.6} aria-hidden="true" />
                            <button class="wf-library-ancestor" disabled={busy} onclick={() => enter(part.id)}>{part.name}</button>
                        {/each}
                        {#if path.length > 1}<ChevronRight size={17} strokeWidth={1.6} aria-hidden="true" />{/if}
                    {:else}
                        <a href="/" class="wf-library-tool" aria-label="Back to Home" data-tooltip="Back to Home">
                            <ArrowLeft size={18} aria-hidden="true" />
                        </a>
                    {/if}
                {/if}
                <h1 class="wf-library-title">{settings && !session ? 'Settings' : session ? 'Notebook' : path.at(-1)?.name ?? 'Library'}</h1>
            </nav>
            {#if library && !settings && !session && !profile && !folder && !access.localOnly}
                {#key library}
                    <TabletSync {library} {access} {connected} {tabletHolders} free={!!policy?.free} empty={!visible.length && !imports.length} />
                {/key}
            {/if}
            {#if library || session}
                <div class="wf-library-actions flex flex-wrap items-center gap-4">
                    {#snippet searchTool()}
                        {#if !inTrash && !imports.length}
                            <button class="wf-library-tool" aria-label="Search library" aria-expanded={!!search}
                                data-tooltip="Search library" disabled={busy || grid?.selecting()} onclick={toggleSearch}>
                                <Search size={16} aria-hidden="true" />
                            </button>
                        {/if}
                    {/snippet}
                    {#snippet trashTool()}
                        {#if !folder && trash.size && !imports.length}
                            <button class="wf-library-tool" aria-label="Trash" data-tooltip="Trash" disabled={busy || grid?.selecting()}
                                onclick={() => enter('trash')}><Trash2 size={16} aria-hidden="true" /></button>
                        {/if}
                    {/snippet}
                    {#if library && !settings && access.localOnly}
                        {@render searchTool()}
                        {@render trashTool()}
                    {/if}
                    {#if library && !settings && !access.localOnly && !inTrash}
                        {#key folder}
                            <LibraryCreate disabled={busy} submit={create} {trashTool} {searchTool}>
                                {#snippet upload()}
                                    <label class="wf-library-tool" data-tooltip="Import files">
                                        <Upload size={16} aria-hidden="true" />
                                        <input class="sr-only" type="file" accept=".pdf,.epub,.rmdoc,.rm,.jpg,.jpeg,.png" multiple aria-label="Import files"
                                            disabled={busy || !!imports.length || grid?.selecting()}
                                            onchange={e => { importFiles(e.currentTarget.files); e.currentTarget.value = '' }} />
                                    </label>
                                {/snippet}
                                {#snippet sort()}
                                    <DropdownMenu.Root>
                                        <DropdownMenu.Trigger class="wf-library-tool wf-library-tool--end" id="library-sort-trigger" data-testid="library-sort"
                                            aria-label="Sort documents" data-tooltip="Sort documents">
                                            <ArrowDownUp size={16} aria-hidden="true" />
                                        </DropdownMenu.Trigger>
                                        <DropdownMenu.Portal>
                                            <DropdownMenu.Content class="wf-library-card-menu" align="end" sideOffset={6}>
                                                <DropdownMenu.RadioGroup value={sortMode} onValueChange={changeSort}>
                                                    {#each Object.entries(sorts) as [mode, label]}
                                                        <DropdownMenu.RadioItem value={mode}>
                                                            <span class="wf-library-sort-check" aria-hidden="true">{#if sortMode === mode}<Check size={14} />{/if}</span>
                                                            {label}
                                                        </DropdownMenu.RadioItem>
                                                    {/each}
                                                </DropdownMenu.RadioGroup>
                                            </DropdownMenu.Content>
                                        </DropdownMenu.Portal>
                                    </DropdownMenu.Root>
                                {/snippet}
                            </LibraryCreate>
                        {/key}
                    {/if}
                    {#if !library && session && !access.localOnly}
                        <button class="wf-link" disabled={busy} onclick={() => download('notebook.weft-key', session!.keyFile)}>Save recovery key</button>
                    {/if}
                    {#if profile}
                        <button class="wf-link" onclick={() => download(profile!.name, profile!.data)}>Save tablet profile</button>
                        <button class="wf-nav" onclick={() => { profile = undefined; transferFailed = false }}>Done</button>
                    {/if}
                </div>
            {/if}
        </div>
        {#if access.localOnly}
            <p class="mb-3 text-gray-7" role="status">
                {#if connected}
                    Sign in and reopen your library to sync changes.
                    <button class="wf-link" disabled={busy} onclick={() => location.reload()}>Reconnect</button>
                {:else}
                    You’re offline. Changes stay in this browser until you sign in and sync.
                {/if}
            </p>
        {/if}
        {#if !access.localOnly && !session && heldEdits.trash.length}
            <p role="status" class="mb-3 wrap-anywhere text-gray-7">
                Edits to {heldEdits.trash.map(name => '“' + name + '”').join(', ')} are saved only in this browser.
                Restore the notebook or its folder in Weft or on the tablet that moved it to Trash.
            </p>
        {/if}
        {#if !access.localOnly && !session && heldEdits.paused.length}
            <p role="status" class="mb-3 wrap-anywhere text-gray-7">
                Edits to {heldEdits.paused.map(name => '“' + name + '”').join(', ')} are saved only in this browser.
                Resume sync in {settings ? '' : 'Settings → '}Storage &amp; sync.
            </p>
        {/if}
        {#if settings && access.localOnly && !session}
            <p class="text-gray-7">Sign in to manage Settings. <a class="wf-link" href="/library">Open Library</a></p>
        {:else if !library && !session}
            <LibrarySignIn {access} journal={journal.signal} {identity} {settings} {recovering} ready={(result, state) => {
                recovering = false
                account = state
                if ('book' in result) session = result
                else {
                    pendingLink = !settings && !!location.hash
                    library = result
                    list()
                    schedule(0)
                }
            }} />
        {:else if settings && terminal && library && account && !access.localOnly}
            <h2 class="mb-3">Connect a tablet</h2>
            <p class="mb-4 text-gray-7">Only continue if you started Weft setup on this computer. The installer will give the connected tablet access to read and edit this library.</p>
            <div class="flex gap-5">
                <button class="wf-link" disabled={busy || checkingAccount} onclick={() => pairTablet()}>Connect tablet</button>
                <button class="wf-nav" disabled={busy} onclick={dismissInstaller}>Cancel</button>
            </div>
        {:else if settings && sent}
            <p role="status">Profile sent. Return to your terminal to finish installing Weft.</p>
            <p class="my-3 text-gray-7">You can save a private copy to reconnect this tablet later. Anyone with the file can read and edit your library.</p>
            <button class="wf-link mr-5" onclick={() => download('tablet.json', sent!)}>Save tablet profile</button>
            <button class="wf-nav" onclick={() => sent = undefined}>Done</button>
        {:else if profile}
            {#if transferFailed}
                <p role="alert">Couldn’t reach the installer. Save this profile, stop the waiting command and run setup with <code>--profile ~/Downloads/tablet.json</code> instead of <code>--connect</code>. Check the file name first.</p>
            {/if}
            <p class="mb-4 text-gray-7">
                Your profile is ready. Save it on your computer, then install it over USB.
                Keep <code>{profile.name}</code> private. It gives the tablet access to
                {#if library}your library. Keep a copy for recovery.{:else}this notebook. Save <code>notebook.weft-key</code> for recovery.{/if}
                <a class="wf-link" href={profile.name === 'tablet.json' ? '/install' : '/docs/self-hosting#install-an-updated-profile'} target="_blank" rel="noopener">Install over USB</a>
            </p>
        {:else if settings && library && account && !access.localOnly}
            <LibrarySettings {account} {access} {identity} busy={busy || checkingAccount} {onPlan}
                pair={() => pairTablet()} manage={() => run(async () => { managing = true })} storage={() => showSync()} />
        {:else}
            {#if status}<p class="mb-3 text-gray-7" role="status">{message}</p>{/if}
            {#if library}
                {#if imports[0]}
                    <div class="mb-3 flex flex-wrap items-center gap-3">
                        <span class="min-w-0 max-w-full [overflow-wrap:anywhere]" role="status">{busy ? 'Importing' : 'Import paused for'} {imports[0].file.name}</span>
                        {#if !busy}
                            <button class="wf-link" onclick={() => resumeImport()}>Retry import</button>
                            <button class="wf-link" onclick={finishImport}>Cancel import</button>
                        {/if}
                    </div>
                    {#if skippedImports}
                        <p class="mb-3 text-red [overflow-wrap:anywhere]" role="status">{skippedImports}</p>
                    {/if}
                {/if}
                {#if limited && !access.localOnly && connected}
                    <p class="mb-3 text-gray-7" role="status">{limited}</p>
                {:else if !access.localOnly && (needsUpdate || paused || waiting)}
                    <p class="mb-3 text-gray-7" role="status">
                        {needsUpdate ? syncUpdate : paused ? 'Can’t refresh the library. Retrying…' : 'Edits saved on this device. Weft will retry sync.'}
                    </p>
                {/if}
                {#if inTrash && visible.length}
                    <p class="mb-4 text-(--library-muted)">
                        Weft keeps the last synced copy. To permanently delete the original, use Trash on your tablet.
                        <a class="wf-link" href="/docs/library#trash" target="_blank" rel="noopener">How to restore items</a>
                    </p>
                {/if}
                {#if search && !inTrash && !imports.length}
                    <LibrarySearch {library} {entries} {cards} {search} {busy} {visit} revision={searchRevision}
                        online={connected && !access.localOnly} close={toggleSearch} />
                {:else if visible.length}
                    {#key folder}
                        <LibraryGrid bind:this={grid} {library} opening={!!opening} revision={searchRevision} online={!access.localOnly && connected} {folders} {notebooks} docs={cards} {busy} {fileTarget}
                            filing={!!filing || editing?.kind === 'move'}
                            readOnly={inTrash || access.localOnly || !connected || !!imports.length} {caption} {syncLabel} menu={inTrash ? restoreAction : actions} {visit}
                            {move} bind:error />
                    {/key}
                {:else if !trashing && (folder || access.localOnly || !connected)}
                    <p class="text-gray-7">{folder === 'trash' ? 'Trash is empty.' : folder ? 'This folder is empty.' : 'No notes were saved in this browser.'}</p>
                {/if}
            {:else}
                <div class="flex flex-wrap gap-4">
                    <button class="wf-link" disabled={busy} onclick={() => run(() => readPage())}>Open notebook</button>
                    {#if !access.localOnly}<button class="wf-link" disabled={busy} onclick={() => pairTablet()}>Add tablet</button>{/if}
                    {#if !access.localOnly}<button class="wf-link" disabled={busy} onclick={() => sync()}>Sync changes</button>{/if}
                </div>
            {/if}
        {/if}
        {#if editing?.kind === 'revise' && library}
            <PdfRevision {library} {access} file={editing.file} original={card(editing.item)} close={() => { list(); dismiss() }} />
        {:else if editing && editing.kind !== 'revise'}
            {@const item = editing.item}
            <LibraryDialog action={{ kind: editing.kind, doc: card(item) }} {busy} {error}
                docs={editing.kind === 'recover' ? cards.filter(doc => !entries.get(doc.id)?.availability) : cards}
                match={editing.match} {recover}
                close={dismiss} duplicate={(name, id) => duplicate(item, name, id)} rename={name => update(item, { name })} move={parent => move([item], parent)} />
        {:else if error && !grid?.inDialog()}
            <p role="alert" class="mt-3 text-red" class:open-status={!!library && !settings}>
                {@render pageError()}
                {#if retryOpen}
                    {@const target = entries.get(retryOpen.document) ?? trash.get(retryOpen.document)}
                    {#if target}
                        <button class="wf-link ml-2" disabled={busy} onclick={() => visit(target, retryOpen?.page, retryOpen?.branch)}>Retry opening</button>
                    {/if}
                {/if}
            </p>
        {/if}
        {#if settings && access.scope.clerkAccount && !access.localOnly && !profile && !session}
            <AccountDataControls {deleted} />
        {/if}
    </section>
{/if}

<style>
    .open-status {
        position: fixed;
        inset: auto 1rem 1.5rem;
        margin-inline: auto;
        z-index: 10;
        width: fit-content;
        max-width: min(calc(100% - 2rem), 32rem);
        max-height: 40vh;
        overflow-y: auto;
        overflow-wrap: anywhere;
        padding: .625rem 1rem;
        background: var(--gray-0);
        border: 1px solid var(--gray-2);
        border-radius: .5rem;
        box-shadow: 0 2px 10px #0001;
    }
    .entry { max-width: 28rem; margin: clamp(0rem, 7vh, 5rem) auto 2rem; }
    .plus-plan {
        display: grid;
        gap: 4px;
        margin: 1rem -1rem -1rem;
        padding: 0.875rem 1rem;
        color: #30342e;
        background: #f5f6f3;
    }
    .plus-plan:hover { background: var(--library-control); }
    .plus-plan:focus-visible { outline-offset: -3px; }
    .compact { display: inline-flex; align-items: center; flex: none; }
    @media (max-width: 399px) {
        .wf-notebook-header > :is(.compact, .wf-editor-icon), .wf-header-menu :global(.tlui-button) {
            min-width: 28px; width: 28px; padding: 0; justify-content: center;
        }
    }
    @media (max-width: 479px) {
        .wf-library-ancestor { font-size: 14px; }
        .wf-library-heading:has(.wf-library-ancestor) { row-gap: 4px; }
        .wf-library-title { width: 100%; }
    }
</style>
