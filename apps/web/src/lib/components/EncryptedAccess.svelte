<script lang="ts">
    import { formatBytes } from '$lib/utils'
    import type { Access } from '$lib/keys'
    import SiteHeader from './SiteHeader.svelte'
    import { currentUserLabel, signOut } from '$lib/auth'
    import { ArrowDownUp, ArrowLeft, ArrowUpRight, Check, ChevronDown, ChevronRight, Cloud, CloudOff, Download, History, FileText, FolderInput, Shapes, SquareCheck, Pencil, Pin, PinOff, Upload } from '@lucide/svelte'
    import syncPaused from './sync-paused.svg?inline'
    import { type LibraryAccess } from '$lib/library-access'
    import LibrarySignIn from './LibrarySignIn.svelte'
    import SyncSelection from './SyncSelection.svelte'
    import LibrarySettings from './LibrarySettings.svelte'
    import LibraryKeys from './LibraryKeys.svelte'
    import { DropdownMenu } from 'bits-ui'
    import LibraryDialog, { folderPath } from './LibraryDialog.svelte'
    import NotebookHeader from './NotebookHeader.svelte'
    import LibraryGrid from './LibraryGrid.svelte'
    import LibraryCreate from './LibraryCreate.svelte'
    import PdfRevision from './PdfRevision.svelte'
    import Editor from '../Editor.svelte'
    import { NotebookPdf, inspectPdf } from '../pdf-render'
    import type { NotebookPage } from '../tldraw/controller'
    import { onDestroy, onMount, tick, untrack } from 'svelte'
    import { pushState, replaceState } from '$app/navigation'
    import { place } from '$lib/library-link'

    type Client = typeof import('../../../../../device/revisions/client')
    type Library = Awaited<ReturnType<Client['Library']['recover']>>
    type Session = Awaited<ReturnType<Client['Notebook']['recover']>>
    type PageHistory = Awaited<ReturnType<Session['book']['editorHistory']>>
    type Item = ReturnType<Library['list']>[number]

    let { access, settings }: { access: Access; settings: boolean } = $props()
    let account = $state.raw<LibraryAccess>()
    let library = $state.raw<Library>()
    let managing = $state(false)
    let recovering = $state(false)
    let profile = $state('')
    let terms = $state<HTMLDialogElement>()
    let accepted = false
    type Request = 'pair' | { reconnect: File }
    let requested: Request = 'pair'
    let folder = $state('')
    let entries = $state.raw<Map<string, Item>>(new Map())
    let selection = $state.raw<Item[]>([])
    let policy = $state.raw<Library['syncWindow']>()
    let syncDialog = $state<HTMLDialogElement>()
    let subject = $state.raw<Item>()
    let syncClose = $state<HTMLButtonElement>()
    let syncError = $state('')
    const selected = $derived(subject && entries.get(subject.document))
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
    let waiting = $state(false)
    let connected = $state(navigator.onLine)
    const mode = () => !access.localOnly && navigator.onLine ? 'prefer-online' : 'local'
    const card = (item: Item) => ({
        id: item.document, parent: item.metadata.parent, name: item.metadata.visibleName, type: item.kind,
    })
    const cards = $derived([...entries.values()].map(card))
    const path = $derived(folderPath(folder, cards))
    type Match = Awaited<ReturnType<Library['recoverShapes']>> & { original: string }
    let editing = $state.raw<{ kind: 'move' | 'rename' | 'revise' | 'recover'; item: Item; file?: File; match?: Match }>()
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
    let dates = $state.raw<Map<string, number>>()
    $effect(() => {
        dates = undefined
        if (!library || canvas || (sortMode !== 'lastOpened' && sortMode !== 'lastModified')) return
        let active = true
        void library.browserDates(sortMode).then(times => { if (active) dates = times }).catch(() => {})
        return () => { active = false }
    })
    const date = (item: Item) => sortMode === 'created' ? Number(item.metadata.createdTime) || 0 :
        Math.max(dates?.get(item.document) ?? 0, Number(sortMode === 'lastOpened' ? item.metadata.lastOpened : item.metadata.lastModified) || 0)
    let sizes = $state.raw<Map<string, number>>()
    const sizeList = $derived(sortMode === 'size' && [...entries.values()]
        .filter(item => item.kind !== 'folder' && !item.availability).map(item => item.document).join())
    $effect(() => {
        sizes = undefined
        if (!sizeList || !library || canvas || !connected || access.localOnly) return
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
    const visible = $derived([...entries.values()].filter(item => item.metadata.parent === folder))
    const folders = $derived(visible.filter(item => item.kind === 'folder').sort(byName))
    const notebooks = $derived(visible.filter(item => item.kind !== 'folder').sort((a, b) =>
        Number(!!b.metadata.pinned) - Number(!!a.metadata.pinned) || order(b) - order(a) || byName(a, b)))
    const syncLabel = (item: Item) => item.availability === 'tablet' ? 'Not syncing'
        : item.availability === 'requested' ? 'Waiting for tablet' : 'Syncing'

    function list() {
        policy = library!.syncWindow
        if (settings) selection = library!.list().filter(item => !item.trashed)
        entries = new Map(library!.list(true).map(item => [item.document, item]))
        if (active?.availability) visited = false
        if (active) folder = active.metadata.parent
        if (!entries.has(folder)) folder = ''
        if (!busy) address()
    }
    let busy = $state(false)
    let saving = $state(false)
    let error = $state('')
    let nativePage = $state.raw<{ name: string; file: Blob }>()

    let session = $state.raw<Session>()
    const active = $derived(session && entries.get(session.document))
    const excluded = $derived(!!(library && session && !active))
    let pages = $state<string[]>([])
    let names = $state.raw<Record<string, string>>({})
    let title = $state('')
    let index = $state(0)
    let displayed = $state('')
    let preview = $state.raw<PageHistory>()
    let menuTarget = $state<HTMLSpanElement>()
    let canvas = $state.raw<NotebookPage>()
    let editor = $state.raw<ReturnType<typeof Editor>>()
    let header = $state.raw<ReturnType<typeof NotebookHeader>>()
    let status = $state('')
    let notice = $state('')
    let pendingText = $state(false)
    let typing = $state(false)

    const pdf = new NotebookPdf()
    let background: { stop: AbortController; task: Promise<void> } | undefined
    let timer: ReturnType<typeof setTimeout> | undefined

    $effect(() => {
        if (access.localOnly) {
            clearTimeout(timer)
            background?.stop.abort()
            terms?.close()
            syncDialog?.close()
            editing = undefined
            imports = []
            managing = false
            profile = ''
        }
    })

    // Revoking the account stops network work immediately. The open
    // notebook keeps its own lifetime for the last encrypted local save.
    const journal = new AbortController()
    export function finishEditing() {
        clearTimeout(timer)
        background?.stop.abort()
        if (editor && !preview) return editor.save()
    }

    onDestroy(() => {
        journal.abort()
        clearTimeout(timer)
        background?.stop.abort()
        pdf.close()
        session?.book.close()
        library?.close()
    })

    async function poll(signal: AbortSignal) {
        const open = library
        const current = () => !signal.aborted && access.current() && open === library
        try {
            // A different browser can pause sync while this page is open.
            if (open && await open.refresh(signal) && current()) {
                list()
                if (!excluded) canvas?.templates?.refresh?.()
            }
            if (!current() || preview) return
            const denied = !excluded && !active?.availability && canvas && session &&
                await exchange(session, canvas, displayed, signal)
            if (!open || !current()) return
            if (denied && await open.refresh(signal) && current()) list()
            if (!current()) return
            const retrying = (await open.resumeEdits(signal, session, true)) > 0
            if (!current()) return
            if (policy && (session || [...entries.values()].some(i => i.availability))) list()
            paused = false
            waiting = retrying
        } catch {
            if (current()) paused = true
        }
    }

    function schedule(delay = 5000) {
        clearTimeout(timer)
        if (access.localOnly || (!canvas && !library) || managing || !access.current()) return
        timer = setTimeout(() => {
            timer = undefined
            if (background || busy || editing?.kind === 'revise' || !access.current() || document.hidden || !navigator.onLine) return schedule()
            const stop = new AbortController()
            const task = poll(stop.signal).finally(() => {
                if (background?.stop !== stop) return
                background = undefined
                if (!timer) schedule()
            })
            background = { stop, task }
        }, delay)
    }

    function syncStatus(held: string[]) {
        return held.length ? (held.length === 1 ? 'One version is' : held.length + ' versions are') + ' still saved separately.'
            : 'Synced with Weft.'
    }

    async function exchange(opened: Session, view: NotebookPage, parent: string, signal: AbortSignal) {
        const { book } = opened
        const foreground = busy
        const current = () => !access.localOnly && !signal.aborted && access.current() && canvas === view && displayed === parent && busy === foreground
        try {
            const held = await book.exchangeEditor(undefined, signal)
            if (!current() || !editor?.idleNotebook()) return
            const target = book.editorUpdate()
            if (target) {
                // Keep accepting input throughout the download. A pen stroke
                // or an unfinished text edit defers only the local handoff.
                const page = pages[index]!
                const order = await book.pages(target)
                const labels = await book.pageNames(target, order)
                const next = order.indexOf(page)
                const data = next < 0 ? undefined : await book.page(target, page)
                const idle = editor?.idleNotebook()
                if (!current() || header?.picking() || idle?.localRevision !== parent) return
                busy = true
                try {
                    const revision = await book.adoptEditor(parent, target)
                    if (!access.current() || canvas !== view) return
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
                    if (canvas === view && book.editorTip() !== parent) {
                        closeBook()
                        error = 'Couldn’t open the updated page. Reopen the document to try again.'
                    }
                    throw Error()
                } finally {
                    busy = foreground
                    address()
                }
            }
            status = syncStatus(held)
            if (!visited && !held.length && !book.editorUpdate()) viewed()
        } catch (cause) {
            if (foreground) throw cause
            if (!current()) return
            if ([409, 423].includes((cause as { status?: number })?.status ?? 0)) {
                if (status === 'Synced with Weft.') status = ''
                return true
            }
            if (editor?.idleNotebook()) status = (cause as { status?: number })?.status === 507
                ? 'Waiting for storage space. Weft will retry.' : 'Sync paused. Weft will retry.'
        }
    }

    // Reading the encrypted page can succeed even if the editor fails to load.
    // Count one foreground visit once the user can edit the notebook.
    let visited = false
    function viewed() {
        if (!canvas || preview || !session || excluded || active?.availability || document.hidden || !access.current()) return
        if (!library || visited) return void session.book.viewed()
        visited = true
        void library.markOpened(session.document, session.book, mode() === 'local').catch(() => {})
    }

    // A shallow history traversal does not run SvelteKit's navigation hooks.
    // Use the same save barrier as a click, serializing rapid Back/Forward.
    let pendingLink = $state(false)
    let following = $state(false)
    $effect(() => {
        if (pendingLink && library && !settings && !busy && !following) untrack(() => void follow())
    })

    function address(push = false) {
        if (!library || settings || pendingLink || following || !access.current()) return
        const target = canvas && session && pages[index] ? 'app/' + session.document + '/' + pages[index]
            : folder ? 'folder/' + folder : ''
        const hash = target ? '#' + library.id + '/' + target : ''
        if (location.hash !== hash) (push ? pushState : replaceState)('/library' + hash, {})
    }

    function enter(id: string) {
        folder = id
        status = error = ''
        address(true)
    }

    async function follow() {
        pendingLink = false
        following = true
        try {
            if (editing || grid?.inDialog() || imports.length || terms?.open || profile || managing) return
            const link = place(location.hash)
            const item = link && (!link.scope || link.scope === library!.id) ? entries.get(link.id) : undefined
            if (location.hash && (!item || (item.kind === 'folder') !== (link?.kind === 'folder'))) {
                error = 'This link is unavailable in this library.'
                return
            }
            syncDialog?.close()
            if (session && (!item || session.document !== item.document)) {
                await run('close')
                if (session || pendingLink || !access.current()) return
                if (item && !entries.has(item.document)) return
            }
            const target = item && entries.get(item.document)
            if (!target || target.kind === 'folder') enter(target?.document ?? '')
            else {
                folder = target.metadata.parent
                if (target.availability) await showSync(target, link?.page)
                else await run(target, link?.page)
            }
        } finally {
            following = false
            address()
        }
    }

    function closeBook() {
        visited = false
        pdf.close()
        session?.book.close()
        session = canvas = preview = undefined
        displayed = ''
        pages = []
        names = {}
        title = ''
        index = 0
    }

    async function readPage(requested?: number | string, history?: PageHistory, version?: string) {
        const book = session!.book
        const parent = history?.parent ?? book.editorTip()
        // Validate the exact target against a pulled update before replacing the canvas.
        const update = typeof requested === 'string' ? book.editorUpdate() : undefined
        const nav = await book.navigation(update ?? parent)
        const order = nav.pages
        const next = typeof requested === 'string' ? order.indexOf(requested)
            : requested ?? (pages.length ? Math.max(0, order.indexOf(pages[index]!)) : nav.index)
        const page = order[next]
        if (!page) throw Error('Page link unavailable')
        if (update) await book.adoptEditor(parent, update)
        const saved = version ?? history?.versions[0] ?? book.editorTip()
        const journal = await book.editorPage(page, version ?? history?.versions[0]).catch(async cause => {
            // An unreadable browser shape must never be saved as an empty
            // overlay. Offer the exact native file from this revision.
            if (cause?.message === 'Invalid page overlay' || cause?.status === 422 || cause?.status === 413) {
                const bytes = await book.read(saved, page + '/ink')
                if (bytes && access.current() && session?.book === book)
                    nativePage = { name: page + '.rm', file: new Blob([bytes as BlobPart]) }
            }
            throw cause
        })
        const { source, revision } = journal
        const paper = source && source.fileIndex !== null
            ? await pdf.render(source.pdfId!, source.fileIndex, () => book.read(revision, 'pdf'), access.signal)
            : undefined
        if (!access.current() || session?.book !== book) return pdf.close()
        preview = history
        displayed = journal.revision
        index = next
        pages = order
        names = nav.names
        title = nav.title
        const owner = library
        const view: NotebookPage = {
            preview: !!history, paper,
            camera: history ? undefined : nav.camera(page),
            templates: journal.template && owner ? {
                current: history?.versions[0] === revision ? history.template ?? journal.template : journal.template,
                load: () => owner.templates(),
                pick: template => { if (!history && canvas === view) void run({ template }) },
            } : undefined,
            current: access.current,
            ready: () => {
                if (canvas !== view || !access.current()) return
                if (!history && typeof requested === 'number') void nav.remember(page).catch(() => {})
                viewed()
            },
            asset: name => book.read(view === canvas ? displayed : journal.revision, page + '/' + name),
            status: message => {
                if (canvas !== view) return
                if (message === 'Saved in this browser.') {
                    notice = ''
                    status = message
                } else notice = message
            },
            editingText: active => { if (canvas === view) typing = active },
            pendingText: pending => { if (canvas === view) pendingText = pending },
            journal: {
                ...journal,
                async commit(parent, ops, photo) {
                    const saved = await journal.commit(parent, ops, photo)
                    if (canvas === view && saved.revision !== parent) {
                        displayed = saved.revision
                        if (notice !== 'Saving…') notice = ''
                        status = 'Saved in this browser.'
                        schedule(650)
                    }
                    return saved
                },
            },
        }
        notice = ''
        pendingText = typing = false
        canvas = view
        schedule(650)
    }

    // Retry the same document ID in the selected folder after a lost reply.
    // Only the unlocked view holds the selected File objects.
    let imports = $state.raw<{ file: File; document: string; parent: string }[]>([])
    function importFiles(files: FileList | null) {
        if (!files?.length || busy || imports.length || !access.current()) return
        imports = Array.from(files, file => ({ file, document: crypto.randomUUID(), parent: folder }))
        void run('import')
    }

    function drop(event: DragEvent) {
        if (settings || access.localOnly || canvas || !library || !event.dataTransfer?.types.includes('Files')) return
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

    async function importOne({ file, document, parent }: typeof imports[number]) {
        if (!navigator.onLine) throw Error()
        const name = file.name.replace(/\.(rm|pdf)$/i, '').trim() || 'Imported'
        const pdf = /\.pdf$/i.test(file.name)
        const limit = pdf ? 128 : 32
        if (!pdf && !/\.rm$/i.test(file.name)) return 'Choose a PDF or a standalone .rm page.'
        if (file.size > limit * 1024 * 1024) return 'This file exceeds the ' + limit + ' MiB limit.'
        try {
            if (pdf) {
                const info = await inspectPdf(file, access.signal)
                if (!access.current()) return
                if (!info) return 'Choose a readable PDF with up to 650 pages and no password.'
                await library!.importPdf(name, parent, document, file, info.count, info.landscape)
            } else await library!.importPage(name, parent, document, file)
        } catch (cause) {
            if (cause instanceof Error && ['Invalid PDF', 'Expected a standalone v6 page without linked images'].includes(cause.message))
                return cause.message
            throw cause
        }
    }

    type Action = Request | 'keys' | 'sync' | 'open' | 'close' | 'add' | 'remove' | 'history' | 'back' | 'restore' | 'import' | Item | number
        | { sync: string; enabled: boolean }
        | { page: string; name: string; previous: string | undefined } | { template: string }
        | { request: string } | { original: Item } | { move: Item[]; parent: string }
        | { recover: string }
        | { create: 'notebook' | 'folder'; name: string; document: string }
        | { item: Item; patch: Parameters<Library['updateItem']>[2] }
    async function run(action: Action, linkedPage?: string) {
        if (!access.current() || busy) return
        const reconnect = typeof action === 'object' && 'reconnect' in action
        if (excluded && action !== 'close' && action !== 'back') return
        if ((action === 'pair' || reconnect) && !accepted &&
            ['https://api.weft.page', 'https://weft.page'].includes(access.scope.relay)) {
            requested = action
            terms?.showModal()
            return
        }
        requested = 'pair'
        if (action === 'remove' && (pages.length < 2 || !confirm('Remove page ' + (index + 1) + ' from this notebook?'))) return
        busy = true
        error = ''
        nativePage = undefined
        const { pair, current, signal } = access
        saving = !!canvas && !preview
        try {
            background?.stop.abort()
            if (editor && saving) await editor.save()
            saving = false
            await background?.task
            if (!current()) return
            if (action === 'import') {
                status = ''
                while (imports.length && current()) {
                    const next = imports[0]!
                    const issue = await importOne(next)
                    if (!current()) return
                    imports = imports.slice(1)
                    if (issue) error += '“' + next.file.name + '” ' + issue + ' '
                }
            } else if (typeof action === 'object' && 'recover' in action) {
                if (editing?.kind !== 'recover') return
                const { item, match } = editing
                const approved = match?.original === action.recover ? match : undefined
                if (!approved) editing = { kind: 'recover', item }
                const result = await library!.recoverShapes(action.recover, item.document, approved)
                if (!current()) return
                if (approved) {
                    status = 'Copied editable shapes to “' + item.metadata.visibleName + '”.'
                    dismiss()
                } else editing = { ...editing, match: { ...result, original: action.recover } }
            } else if (typeof action === 'object' && 'sync' in action) {
                syncError = ''
                await library!.setSync(action.sync, action.enabled)
                if (current()) list()
            } else if (action === 'keys') {
                managing = true
            } else if (reconnect) {
                const file = action.reconnect
                if (!library || file.size > 1 << 20) throw Error()
                if (await library.refresh()) list()
                const updated = await library.reconnectTablet(await file.text(), pair)
                if (current()) profile = JSON.stringify(updated)
            } else if (action === 'pair') {
                if (library) {
                    if (await library.refresh()) list()
                } else await session!.book.pull()
                const paired = library ? await library.pairTablet(pair) : session!.tabletProfile(await pair())
                if (current()) profile = JSON.stringify(paired)
            } else if (typeof action === 'object' && 'request' in action) {
                syncError = ''
                syncClose?.focus()
                await library!.requestSync(action.request, AbortSignal.any([signal, AbortSignal.timeout(12000)]))
                if (current()) list()
            } else if (typeof action === 'object' && 'original' in action) {
                const { book } = await library!.open(action.original.document, mode())
                try {
                    const source = await book.read(book.editorTip(), 'pdf')
                    if (!source) throw Error()
                    const name = action.original.metadata.visibleName
                    download(/\.pdf$/i.test(name) ? name : name + '.pdf', new Blob([source as BlobPart], { type: 'application/pdf' }))
                } finally { book.close() }
            } else if (typeof action === 'object' && ('page' in action || 'template' in action)) {
                if ('page' in action && action.previous !== names[action.page]) throw Error('Page name changed')
                const book = session!.book
                const revision = 'template' in action
                    ? await book.setTemplate(displayed, pages[index]!, action.template)
                    : await book.renamePage(displayed, action.page, action.name)
                if (!current()) return
                const idle = editor?.idleNotebook()
                if (idle) {
                    idle.refreshJournal(displayed, { revision, doc: idle.document, overlay: idle.currentOverlay })
                    displayed = revision
                    if ('template' in action) canvas?.templates?.changed?.(action.template)
                    else names = { ...names, [action.page]: action.name }
                } else await readPage()
                status = 'Saved in this browser.'
                schedule(650)
            } else if (typeof action === 'object' && 'move' in action) {
                if (!connected) {
                    error = 'Reconnect to move these items.'
                    return
                }
                const { move, parent } = action
                const source = move[0]!.metadata.parent
                status = ''
                try {
                    await library!.moveItems(move, source, parent)
                    await library!.refresh(signal)
                } finally {
                    if (current()) list()
                }
                if (!current()) return
                if (editing?.kind === 'move') dismiss()
                const count = move.filter(item => entries.get(item.document)?.metadata.parent === parent).length
                const name = parent ? entries.get(parent)?.metadata.visibleName ?? 'the destination' : 'Library'
                if (count === move.length) status = `Moved ${count} ${count === 1 ? 'item' : 'items'} to ${name}.`
                else error = `Only ${count} of ${move.length} items are in ${name}. Check the Library before retrying.`
                return true
            } else if (typeof action === 'object' && ('create' in action || 'patch' in action)) {
                try {
                    if ('create' in action) await library!.createItem(action.create, action.name, folder, action.document)
                    else await library!.updateItem(action.item.document, action.item.listingRevision, action.patch)
                } finally {
                    // The directory may have advanced even if opening the page failed.
                    if (current()) list()
                }
                if (!current()) return
                if (editing) dismiss()
                status = ''
                return true
            } else if (typeof action === 'object') {
                if (!session) {
                    const opened = await library!.open(action.document, mode())
                    if (!current()) return opened.book.close()
                    session = opened
                }
                await readPage(linkedPage)
            } else if (action === 'add' || action === 'remove') {
                const order = pages.slice()
                const adding = action === 'add'
                const id = adding ? crypto.randomUUID() : pages[index]!
                if (adding) order.splice(index + 1, 0, id)
                else order.splice(index, 1)
                await session!.book.saveOrder(displayed, order, adding ? { add: id } : { retire: id })
                if (!current()) return
                canvas = undefined
                status = 'Saved in this browser.'
                await readPage(adding ? index + 1 : Math.min(index, order.length - 1))
            } else if (action === 'close') {
                canvas = undefined
                address(true)
                pdf.close()
                clearTimeout(timer)
                if (library) {
                    status = ''
                    const { book } = session!
                    try {
                        if (excluded) status = 'Sync is off for this notebook.'
                        else if (mode() === 'local') waiting = (await book.pending()).length > 0
                        else if ((await book.pending()).length) {
                            const held = await book.exchangeEditor(undefined, AbortSignal.timeout(4000))
                            if (held.length) status = syncStatus(held)
                        }
                    } catch {
                        waiting = true
                    }
                    closeBook()
                    if (current()) list()
                }
            } else if (action === 'back') {
                await readPage()
            } else if (preview && typeof action === 'number') {
                await readPage(index, preview, preview.versions[action] ?? preview.separate[action - preview.versions.length])
            } else if (action === 'sync' && canvas) {
                await exchange(session!, canvas, displayed, AbortSignal.timeout(12_000))
            } else if (action === 'sync' || action === 'history' || action === 'restore') {
                const { book } = session!
                const page = pages[index]!
                if (action === 'restore') await book.restorePage(page, preview!.parent, displayed)
                const held = mode() === 'local' && action === 'history' ? null : await book.syncEditor(undefined, AbortSignal.timeout(12_000))
                if (!current()) return
                if (action === 'history') {
                    const history = await book.editorHistory(page, held ?? [])
                    await readPage(undefined, history)
                } else if (canvas) await readPage()
                if (held) status = syncStatus(held)
            } else {
                await readPage(action === 'open' ? undefined : action)
            }
        } catch (cause) {
            if (session && canvas && !preview && !saving && displayed !== session.book.editorTip()) closeBook()
            else if (library && !canvas) closeBook()
            if (typeof action === 'object' && 'recover' in action && editing?.kind === 'recover' &&
                [409, 422].includes((cause as { status?: number })?.status ?? 0)) {
                editing = { kind: 'recover', item: editing.item }
            }
            if (typeof action === 'object' && 'sync' in action) {
                await library?.refresh(signal).catch(() => {})
                if (current() && library) {
                    list()
                    syncError = 'Couldn’t confirm the change. Check the selection and try again.'
                }
                return
            }
            if (typeof action === 'object' && 'request' in action) {
                if (current() && syncDialog?.open) syncError = 'Couldn’t confirm the request. Try again.'
                return
            }
            if ((cause as { status?: number })?.status === 423 && library && current() && !editing) {
                await library.refresh(signal).catch(() => {})
                if (!current()) return
                list()
                if (active?.availability) return void showSync(active)
                if (typeof action === 'object' && 'metadata' in action && entries.get(action.document)?.availability)
                    return void showSync(action, linkedPage)
            }
            error = nativePage ? 'Weft can’t edit this page. You can still open it on your tablet.'
                : (cause as { status?: number })?.status === 423 ? 'Open this item on your tablet while it’s online to sync it.'
                : cause instanceof Error && cause.message === 'Page link unavailable' ? 'This page is no longer available.'
                : saving ? 'Couldn’t save this page. Try again before leaving.'
                : (cause as { name?: string })?.name === 'QuotaExceededError' ? 'This browser is out of space. Free some space and try again.'
                : cause instanceof Error && cause.message === 'Reconnect to open this document' ? 'Reconnect to open this document.'
                : action === 'import' ? !navigator.onLine ? 'Reconnect to import. Keep this tab open to retry.'
                    : (cause as { status?: number })?.status === 507 ? 'There isn’t enough storage for this import.'
                    : 'Couldn’t confirm the import. Check the file and your connection before retrying.'
                : typeof action === 'object' && 'template' in action ? 'Couldn’t change this page template.'
                : typeof action === 'object' && 'page' in action ? 'Couldn’t save this page name. Check the page and try again.'
                : typeof action === 'object' && 'move' in action ? (cause as { status?: number }).status === 413
                    ? action.move.filter(item => item.kind !== 'folder').length > 127 ? 'Move up to 127 files at a time.'
                        : 'That selection is too large to move at once. Select fewer items.'
                    : (cause as { status?: number }).status === 409
                        ? 'The selection changed. Close this dialog and select the items again.'
                        : 'Couldn’t confirm the move. Check the folder before trying again.'
                : typeof action === 'object' && 'recover' in action ? (cause as { status?: number })?.status === 409
                    ? 'A notebook changed. Sync both notebooks and check the pages again.'
                    : (cause as { status?: number })?.status === 422
                        ? 'Use an unedited copy of a notebook with shapes. Each page must match once, with a blank background and no photos.'
                        : 'Couldn’t confirm the copy. Sync both notebooks and try again.'
                : typeof action === 'object' && 'original' in action ? 'Couldn’t download the original PDF.'
                : cause instanceof Error && cause.message === 'Missing PDF background' ? 'Open this document on your tablet and let it sync before you try again.'
                : cause instanceof Error && cause.message === 'Could not display this PDF page' ? 'Couldn’t display this PDF page.'
                : cause === 'Unsupported notebook catalogue' ? 'The browser editor needs a v2 notebook. Open this document on your tablet.'
                : mode() === 'local' && typeof action === 'object' ? 'Reconnect to open notes that aren’t on this device.'
                : action === 'history' ? 'Couldn’t load history. Sync changes and try again.'
                : action === 'restore' ? 'Couldn’t confirm the restore. Go back and sync to see the latest version.'
                : action === 'back' ? 'Couldn’t reopen this page.'
                : action === 'sync' ? 'Couldn’t finish syncing. Try again.'
                : action === 'add' || action === 'remove' ? (canvas ? 'Couldn’t save the page list.' : 'Page list saved. Reopen the notebook.')
                : reconnect ? 'Couldn’t reconnect. Choose the last profile installed on this tablet and check your connection.'
                : action === 'pair' ? 'Couldn’t create the tablet profile.'
                : typeof action === 'object' && 'patch' in action ? (cause as { status?: number })?.status === 409
                    ? 'This item changed. Reopen the menu to try again.'
                    : 'Couldn’t save this change. Check your connection and try again.'
                : typeof action === 'object' && 'create' in action ? (cause as { status?: number })?.status === 507
                    ? 'There isn’t enough storage to create this ' + action.create + '.'
                    : 'Couldn’t confirm the new ' + action.create + '. Try again.'
                : typeof action === 'object' ? 'Couldn’t open this notebook. Check your connection and the notebook format.'
                : 'Couldn’t open this page.'
        } finally {
            busy = saving = false
            if (current() && (action === 'sync' || typeof action === 'object' && ('page' in action || 'template' in action))) {
                await tick()
                editor?.resumeInput()
            }
            if (action === 'import' && current()) list()
            if (library && !canvas) schedule(0)
            address(action !== 'remove')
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
    {#if nativePage}
        {@const page = nativePage}
        <button class="wf-link" onclick={() => download(page.name, page.file)}>Download .rm</button>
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
                    <DropdownMenu.Item onSelect={() => void run({ original: item })}>
                        <Download size={16} /> Download original PDF
                    </DropdownMenu.Item>
                {/if}
                {#if item.kind === 'notebook'}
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
                <DropdownMenu.Item onSelect={() => void run({ item, patch: { pinned: !item.metadata.pinned } })}>
                    {#if item.metadata.pinned}<PinOff size={16} /> Unpin{:else}<Pin size={16} /> Pin{/if}
                </DropdownMenu.Item>
            </DropdownMenu.Content>
        </DropdownMenu.Portal>
    </DropdownMenu.Root>
{/snippet}

<svelte:window onhashchange={() => pendingLink = true} ononline={() => { connected = true; schedule(0) }} onoffline={() => connected = false} ondragover={drop} ondrop={drop} ondragleave={e => { if (!e.relatedTarget) fileTarget = '' }} />
<svelte:document onvisibilitychange={() => {
    if (document.hidden) return
    if (editor?.idleNotebook()) viewed()
    schedule(0)
}} />

{#if !canvas}
    <SiteHeader>
        {#snippet libraryAccount()}
            {#if identity && !access.localOnly}
                <span class="wf-library-account-label hidden truncate sm:inline" title={identity}>{identity}</span>
            {/if}
            {#if settings}
                <a href="/library" class="wf-nav">Library</a>
            {:else if !access.localOnly}
                <a href="/settings" id="library-settings" class="wf-nav">Settings</a>
            {/if}
            {#if !access.localOnly}<button class="wf-nav cursor-pointer" onclick={leave}>Sign out</button>{/if}
        {/snippet}
    </SiteHeader>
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
                <SyncSelection items={selection} usage={account.usage} disabled={busy || !connected}
                    set={(sync, enabled) => run({ sync, enabled })} />
            {/if}
        {:else if !selected}
            <p>This item is no longer in your library.</p>
        {:else if !selected.availability}
            <p>{canvas ? 'Sync has resumed.' : 'Ready to open.'}</p>
        {:else if !connected || access.localOnly}
            <p>Open this {kind} on your tablet while it’s online. To request it here, reconnect to Weft.</p>
        {:else if selected.availability === 'requested'}
            <p>Sync will start when your tablet comes online. Keep it awake until this {kind} is ready.</p>
        {:else if selected.availability === 'returning'}
            <p>Syncing this {kind}. Keep your tablet awake and connected.</p>
        {:else}
            <p>Open this {kind} on your tablet or request it here. Keep your tablet awake and online while it syncs.</p>
        {/if}
        {#if policy?.free && !subject}
            <p class="mt-2 text-(--library-muted)">Weft Free syncs files for 50 days after you last open them. Older files can stop syncing sooner if you reach {allowance}.</p>
        {:else if policy?.free && selected && !canvas}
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
                onclick={() => { syncDialog?.close(); void run(selected!, syncPage) }}>Open</button>
        {:else if selected?.availability === 'tablet' && connected && !access.localOnly}
            <button class="wf-dialog-button wf-library-dialog-primary" disabled={busy}
                onclick={() => void run({ request: selected!.document })}>{busy ? 'Requesting…' : 'Request sync'}</button>
        {/if}
    </div>
    {#if policy?.free && (!subject || selected?.availability === 'tablet')}
        <a class="plus-plan" href="/#pricing" target="_blank" rel="noopener">
            <span class="flex items-center gap-1 font-semibold">Weft+ <ArrowUpRight size={15} aria-hidden="true" /></span>
            <span>Sync your whole library with more space and no 50-day limit.</span>
            <span class="text-xs text-(--library-muted)">Coming soon · US$3.99/month or US$39.99/year</span>
        </a>
    {/if}
</dialog>

{#if canvas && session}
    <div class="wf-notebook fixed inset-0 z-[500] bg-gray-0 max-sm:[--wf-dock-width:48px]!" style:--wf-dock-width={canvas.templates ? '90px' : '48px'}>
        <header class="wf-notebook-header max-sm:gap-0!" aria-label="Encrypted notebook">
            <span bind:this={menuTarget} inert={excluded} class="wf-header-menu"></span>
            {#if busy && !saving}
                <span class="text-xs text-gray-7" role="status">Working…</span>
            {:else if preview}
                <button class="wf-path-button shrink-0" disabled={busy} onclick={() => run('back')}>Back</button>
                <select class="min-w-0 bg-transparent" aria-label="Page version" disabled={busy || excluded} value={displayed}
                    onchange={event => {
                        const next = event.currentTarget.selectedIndex
                        event.currentTarget.value = displayed
                        void run(next)
                    }}>
                    {#each preview.versions as id, i}
                        {@const source = preview.sources[i]}
                        {@const from = source ? preview.versions.indexOf(source) : -1}
                        <option value={id}>
                            {i === 0 ? 'Current version' : 'Version ' + (preview.versions.length - i)}{source ? ' · Restored' : ''}{from < 0 ? '' : ' from version ' + (preview.versions.length - from)}
                        </option>
                    {/each}
                    {#each preview.separate as id, i}
                        <option value={id}>Saved separately{preview.separate.length > 1 ? ' ' + (i + 1) : ''}</option>
                    {/each}
                </select>
                {#if excluded}
                    <span class="text-xs">Sync is off in Settings.</span>
                {:else if preview.pending || preview.separate.includes(displayed)}
                    <span class="text-xs">Read only</span>
                {:else if displayed !== preview.versions[0] && !preview.matchesCurrent(displayed)}
                    {#if !preview.matchesPaper(canvas.journal.source)}
                        <span class="text-xs">This version uses a different page background.</span>
                    {:else if access.localOnly || !connected}
                        <span class="text-xs">Reconnect to restore this version.</span>
                    {:else if navigator.locks}
                        <button class="wf-path-button shrink-0 text-blue" disabled={busy} onclick={() => run('restore')}>Restore</button>
                    {:else}
                        <span class="text-xs">This browser can only preview versions.</span>
                    {/if}
                {/if}
            {:else}
                <button class="wf-editor-icon" disabled={busy} onclick={() => run('close')} aria-label="Close" data-tooltip="Back to Library">
                    <ArrowLeft size={18} aria-hidden="true" />
                </button>
                <NotebookHeader bind:this={header} {pages} {names} {index} title={active?.metadata.visibleName ?? title} busy={busy || excluded} notebook={!canvas.journal.source}
                    jump={run} rename={(page, name, previous) => run({ page, name, previous })} />
                <button class="wf-path-button compact" disabled={busy || excluded} onclick={() => run('history')} aria-label="History">
                    <History size={18} aria-hidden="true" class="sm:hidden" /><span class="max-sm:hidden">History</span>
                </button>
                {#if active?.availability}
                    <button class="wf-path-button compact gap-1" disabled={busy} onclick={() => showSync(active)} aria-label={syncLabel(active)}>
                        {#if active.availability === 'tablet'}<CloudOff size={18} aria-hidden="true" />
                        {:else}<Cloud size={18} aria-hidden="true" />{/if}
                        <span class="max-sm:sr-only">{syncLabel(active)}</span>
                    </button>
                {:else if !access.localOnly && !excluded}
                    <button class="wf-path-button compact" disabled={busy} onclick={() => run('sync')} aria-label="Sync">
                        <Cloud size={18} aria-hidden="true" class="sm:hidden" /><span class="max-sm:hidden">Sync</span>
                    </button>
                {/if}
                <span class="max-sm:fixed max-sm:left-3 max-sm:top-14 text-xs text-gray-7" aria-live="polite">
                    {error ? '' : pendingText ? 'Text hasn’t saved yet. Keep this page open and reconnect.'
                        : typing ? 'Finish editing to save text.'
                        : excluded ? 'Sync is off. Edits stay in this browser.'
                        : notice || (access.localOnly && status !== 'Saved in this browser.' ? 'Editing offline.'
                            : active?.availability && status === 'Synced with Weft.' ? '' : status)}
                    {#if active?.availability && !typing && !pendingText && !error && !notice}
                        <span class="sm:hidden bg-gray-0">{syncLabel(active)}</span>
                    {/if}
                </span>
            {/if}
        </header>
        <div inert={busy || excluded} translate="no" spellcheck="false" {...{ autocorrect: 'off', writingsuggestions: 'false' }} autocapitalize="off">
            {#key canvas}
                <Editor bind:this={editor} docId={session.document} pageId={pages[index]!} notebook={canvas} {menuTarget} />
            {/key}
        </div>
        {#if error}<p role="alert" class="fixed top-14 left-3 z-[500] bg-gray-0 p-2 text-sm text-red">{@render pageError()}</p>{/if}
    </div>
{/if}
{#if managing && library}
    <section class="wf-library text-sm">
        <div class="wf-library-toolbar">
            <h1 class="wf-library-heading">Recovery key</h1>
        </div>
        <LibraryKeys {library} account={account!} {download} current={access.signedIn}
            reconnect={async file => {
                managing = false
                await tick()
                await run({ reconnect: file })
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
    <section class="wf-library text-sm" class:wf-content-column={settings && !session}>
        <dialog bind:this={terms} class="wf-dialog wf-library-dialog" aria-labelledby="terms-title"
            onclose={() => { requested = 'pair'; schedule() }}>
            <h3 id="terms-title">Hosted Weft</h3>
            <p class="my-4">
                <a href="/terms" target="_blank" rel="noopener" class="wf-link">Read the Hosted Terms</a> ·
                <a href="/privacy" target="_blank" rel="noopener" class="wf-link">Privacy Notice</a>
            </p>
            <form onsubmit={event => {
                event.preventDefault()
                accepted = true
                void run(requested)
                terms?.close()
            }}>
                <label><input type="checkbox" required /> I agree to the Hosted Terms.</label>
                <div class="wf-dialog-actions">
                    <button class="wf-dialog-button" type="button" onclick={() => terms?.close()}>Cancel</button>
                    <button class="wf-dialog-button wf-library-dialog-primary" type="submit">Continue</button>
                </div>
            </form>
        </dialog>
        <div class="wf-library-toolbar">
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
            {#if library || session}
                <div class="flex flex-wrap items-center gap-4">
                    {#if library && !settings && !access.localOnly}
                        {#key folder}
                            <LibraryCreate disabled={busy} submit={(create, name, document) => run({ create, name, document })}>
                                {#snippet upload()}
                                    <label class="wf-library-tool" data-tooltip="Import PDF or .rm">
                                        <Upload size={16} aria-hidden="true" />
                                        <input class="sr-only" type="file" accept=".pdf,.rm" multiple aria-label="Import files"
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
                        <button class="wf-link" onclick={() => download('tablet.json', profile)}>Save tablet profile</button>
                        <button class="wf-nav" onclick={() => profile = ''}>Done</button>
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
        {#if !library && !session}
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
            {#if settings}
                <a class="wf-link mt-6 inline-block" href="/settings/keys">Account and devices</a>
            {/if}
        {:else if profile}
            <p class="mb-4 text-gray-7">
                Keep <code>tablet.json</code> private. It gives the tablet access to
                {#if library}your library. Keep a copy for recovery.{:else}this notebook. Save <code>notebook.weft-key</code> for recovery.{/if}
                <a class="wf-link" href="/install" target="_blank" rel="noopener">Install over USB</a>
            </p>
        {:else if settings && library && account && !access.localOnly}
            <LibrarySettings {account} {access} {identity} {busy}
                pair={() => run('pair')} manage={() => run('keys')} storage={() => showSync()} />
        {:else}
            {#if status}<p class="mb-3 text-gray-7" role="status">{status}</p>{/if}
            {#if library}
                {#if imports[0]}
                    <div class="mb-3 flex flex-wrap items-center gap-3">
                        <span role="status">{busy ? 'Importing' : 'Import paused for'} {imports[0].file.name}</span>
                        {#if !busy}
                            <button class="wf-link" onclick={() => run('import')}>Retry import</button>
                            <button class="wf-link" onclick={() => { imports = []; error = '' }}>Cancel import</button>
                        {/if}
                    </div>
                {/if}
                {#if limited && !access.localOnly && connected}
                    <p class="mb-3 text-gray-7" role="status">{limited}</p>
                {:else if !access.localOnly && (paused || waiting)}
                    <p class="mb-3 text-gray-7" role="status">
                        {paused ? 'Can’t refresh the library. Retrying…' : 'Edits saved on this device. Weft will retry sync.'}
                    </p>
                {/if}
                {#if visible.length}
                    {#key folder}
                        <LibraryGrid bind:this={grid} {library} online={!access.localOnly && connected} {folders} {notebooks} docs={cards} {busy} {fileTarget}
                            readOnly={access.localOnly || !connected || !!imports.length} {caption} {syncLabel} menu={actions}
                            visit={item => {
                                if (item.kind === 'folder') enter(item.document)
                                else if (item.availability) void showSync(item)
                                else void run(item)
                            }}
                            move={(move, parent) => run({ move, parent })} bind:error />
                    {/key}
                {:else}
                    <p class="text-gray-7">{folder ? 'This folder is empty.' : access.localOnly ? 'No notes were saved in this browser.'
                        : 'Create a notebook or add your tablet in Settings.'}</p>
                {/if}
            {:else}
                <div class="flex flex-wrap gap-4">
                    <button class="wf-link" disabled={busy} onclick={() => run('open')}>Open notebook</button>
                    {#if !access.localOnly}<button class="wf-link" disabled={busy} onclick={() => run('pair')}>Add tablet</button>{/if}
                    {#if !access.localOnly}<button class="wf-link" disabled={busy} onclick={() => run('sync')}>Sync changes</button>{/if}
                </div>
            {/if}
        {/if}
        {#if editing?.kind === 'revise' && library}
            <PdfRevision {library} {access} file={editing.file} original={card(editing.item)} close={() => { list(); dismiss() }} />
        {:else if editing && editing.kind !== 'revise'}
            {@const item = editing.item}
            <LibraryDialog action={{ kind: editing.kind, doc: card(item) }} {busy} {error}
                docs={editing.kind === 'recover' ? cards.filter(doc => !entries.get(doc.id)?.availability) : cards}
                match={editing.match} recover={source => run({ recover: source })}
                close={dismiss} rename={name => run({ item, patch: { name } })} move={parent => run({ move: [item], parent })} />
        {:else if error && !grid?.inDialog()}
            <p role="alert" class="mt-3 text-red">{@render pageError()}</p>
        {/if}
    </section>
{/if}

<style>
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
    @media (max-width: 479px) {
        .wf-library-ancestor { font-size: 14px; }
        .wf-library-heading:has(.wf-library-ancestor) { row-gap: 4px; }
        .wf-library-title { width: 100%; }
    }
</style>
