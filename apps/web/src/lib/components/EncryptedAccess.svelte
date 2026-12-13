<script lang="ts">
    import type { Access } from '$lib/keys'
    import SiteHeader from './SiteHeader.svelte'
    import { currentUserLabel, signOut } from '$lib/auth'
    import { ArrowDownUp, ArrowLeft, ArrowUpRight, Check, ChevronDown, ChevronRight, Cloud, CloudOff, Download, History, FileText, FolderClosed, FolderInput, Notebook, Pencil, Pin, PinOff, Upload, X } from '@lucide/svelte'
    import syncPaused from './sync-paused.svg?inline'
    import LibraryKeys from './LibraryKeys.svelte'
    import { DropdownMenu } from 'bits-ui'
    import LibraryDialog, { folderPath } from './LibraryDialog.svelte'
    import LibraryCreate from './LibraryCreate.svelte'
    import PdfRevision from './PdfRevision.svelte'
    import Editor from '../Editor.svelte'
    import { NotebookPdf, inspectPdf } from '../pdf-render'
    import type { NotebookPage } from '../tldraw/controller'
    import { onDestroy, onMount, tick } from 'svelte'

    const load = () => import('../../../../../device/revisions/client')
    type Client = Awaited<ReturnType<typeof load>>
    type Library = Awaited<ReturnType<Client['Library']['recover']>>
    type Session = Awaited<ReturnType<Client['Notebook']['recover']>>
    type PageHistory = Awaited<ReturnType<Session['book']['editorHistory']>>
    type Item = ReturnType<Library['list']>[number]

    let { access }: { access: Access } = $props()
    let picker = $state<HTMLInputElement>()
    let library = $state.raw<Library>()
    let managing = $state(false)
    // A download can be canceled. Only activate the library after reading the file back.
    let pending = $state.raw<Library>()
    let downloaded = $state(false)
    let profile = $state('')
    let terms = $state<HTMLDialogElement>()
    let accepted = false
    type Request = 'create' | 'pair' | { reconnect: File }
    let requested: Request = 'create'
    let folder = $state('')
    let entries = $state.raw<Map<string, Item>>(new Map())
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
        : policy?.paused ? 'Sync paused at the ' + allowance + ' limit. Connect your tablet so Weft can make room.' : '')

    async function showSync(item?: Item) {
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
    let editing = $state.raw<{ kind: 'move' | 'rename' | 'revise'; item: Item; file?: File }>()
    let fileTarget = $state('')
    let identity = $state<string | null>(null)
    onMount(() => {
        if (access.signedIn()) void currentUserLabel().then(label => {
            if (access.signedIn()) identity = label
        }).catch(() => {})
    })
    function leave() {
        access.lock()
        void signOut().finally(() => location.reload())
    }
    function dismiss() {
        const id = editing?.item.document
        editing = undefined
        error = ''
        void tick().then(() => {
            const trigger = document.getElementById('library-card-actions-' + id)
                ?? document.getElementById('library-settings')
            trigger?.focus()
        })
    }
    const sorts = { lastModified: 'Last modified', lastOpened: 'Last opened', created: 'Date created', name: 'Name' }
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
    function caption(item: Item) {
        const time = date(item)
        return time > 0 ? new Date(time).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
            : sortMode === 'lastOpened' ? 'Never opened' : ''
    }
    const visible = $derived([...entries.values()].filter(item => item.metadata.parent === folder))
    const folders = $derived(visible.filter(item => item.kind === 'folder').sort(byName))
    const notebooks = $derived(visible.filter(item => item.kind !== 'folder').sort((a, b) =>
        Number(!!b.metadata.pinned) - Number(!!a.metadata.pinned) || (sortMode === 'name' ? 0 : date(b) - date(a)) || byName(a, b)))
    const syncLabel = (item: Item) => item.availability === 'tablet' ? 'Not syncing'
        : item.availability === 'requested' ? 'Waiting for tablet' : 'Syncing'

    function list() {
        policy = library!.syncWindow
        entries = new Map(library!.list(true).map(item => [item.document, item]))
        if (active?.availability) visited = false
        if (!entries.has(folder)) folder = ''
    }
    let busy = $state(false)
    let saving = $state(false)
    let error = $state('')

    let session = $state.raw<Session>()
    const active = $derived(session && entries.get(session.document))
    let pages = $state<string[]>([])
    let index = $state(0)
    let displayed = $state('')
    let preview = $state.raw<PageHistory>()
    let menuTarget = $state<HTMLSpanElement>()
    let canvas = $state.raw<NotebookPage>()
    let editor = $state.raw<ReturnType<typeof Editor>>()
    let status = $state('')
    let notice = $state('')
    let pendingText = $state(false)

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

    onDestroy(() => {
        clearTimeout(timer)
        background?.stop.abort()
        pdf.close()
        session?.book.close()
        pending?.close()
        library?.close()
    })

    async function poll(signal: AbortSignal) {
        const open = library
        const held = active?.availability
        const unavailable = !held && canvas && session && await exchange(session, canvas, displayed, signal)
        if (!open || signal.aborted || !access.current() || open !== library) return
        try {
            const refresh = !!(!session || held || unavailable)
            const changed = refresh && await open.refresh(signal)
            if (signal.aborted || !access.current() || open !== library) return
            const retrying = (await open.resumeEdits(signal, session, refresh)) > 0
            if (signal.aborted || !access.current() || open !== library) return
            // Resuming a queued edit can request a return or release a hold
            // even if the directory revision itself stayed the same.
            if (changed || held || unavailable || policy && (session || [...entries.values()].some(i => i.availability))) list()
            if (held && !active?.availability && canvas && session) await exchange(session, canvas, displayed, signal)
            paused = false
            waiting = retrying
        } catch {
            if (!signal.aborted && access.current() && open === library) paused = true
        }
    }

    function schedule(delay = 5000) {
        clearTimeout(timer)
        if (access.localOnly || (!canvas && !library) || preview || managing || !access.current()) return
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
        const current = () => !access.localOnly && !signal.aborted && access.current() && canvas === view && displayed === parent && !busy
        try {
            const held = await book.exchangeEditor(undefined, signal)
            if (!current() || !editor?.idleNotebook()) return
            const target = book.editorUpdate()
            if (target) {
                // Keep accepting input throughout the download. A pen stroke
                // or an unfinished text edit defers only the local handoff.
                const page = pages[index]!
                const order = await book.pages(target)
                const next = order.indexOf(page)
                const data = next < 0 ? undefined : await book.page(target, page)
                const idle = editor?.idleNotebook()
                if (!current() || idle?.localRevision !== parent) return
                busy = true
                try {
                    const revision = await book.adoptEditor(parent, target)
                    if (!access.current() || canvas !== view) return
                    if (!data || book.editorAuthor !== view.journal.authorUuid ||
                        JSON.stringify(data.source) !== JSON.stringify(view.journal.source)) await readPage()
                    else {
                        displayed = revision
                        pages = order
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
                    busy = false
                }
            }
            status = syncStatus(held)
            if (!visited && !held.length && !book.editorUpdate()) viewed()
        } catch (cause) {
            if (!current()) return
            if ((cause as { status?: number })?.status === 423) {
                if (status === 'Synced with Weft.') status = ''
                return true
            }
            if (editor?.idleNotebook()) status = 'Sync paused. Weft will retry.'
        }
    }

    // Reading the encrypted page can succeed even if the editor fails to load.
    // Count one foreground visit once the user can edit the notebook.
    let visited = false
    function viewed() {
        if (!canvas || preview || !session || active?.availability || document.hidden || !access.current()) return
        if (!library || visited) return void session.book.viewed()
        visited = true
        void library.markOpened(session.document, session.book, mode() === 'local').catch(() => {})
    }

    function closeBook() {
        visited = false
        pdf.close()
        session?.book.close()
        session = canvas = preview = undefined
        displayed = ''
        pages = []
        index = 0
    }

    async function readPage(requested?: number, history?: PageHistory, version?: string) {
        const book = session!.book
        const order = await book.pages(history?.parent ?? book.editorTip())
        const next = requested ?? Math.max(0, order.indexOf(pages[index]!))
        const page = order[next]
        if (!page) throw Error()
        const journal = await book.editorPage(page, version ?? history?.versions[0])
        const { source, revision } = journal
        const paper = source && source.fileIndex !== null
            ? await pdf.render(source.pdfId!, source.fileIndex, () => book.read(revision, 'pdf'), access.signal)
            : undefined
        if (!access.current() || session?.book !== book) return pdf.close()
        preview = history
        displayed = journal.revision
        index = next
        pages = order
        const view: NotebookPage = {
            preview: !!history, paper,
            current: access.current,
            ready: () => { if (canvas === view) viewed() },
            asset: name => book.read(view === canvas ? displayed : journal.revision, page + '/' + name),
            status: message => {
                if (canvas !== view) return
                if (message === 'Saved in this browser.') {
                    notice = ''
                    status = message
                } else notice = message
            },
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
        pendingText = false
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
        if (access.localOnly || canvas || (!library && !pending) || !event.dataTransfer?.types.includes('Files')) return
        event.preventDefault()
        if (!library || profile || editing || managing || syncDialog?.open || busy) return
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

    type Action = Request | 'keys' | 'sync' | 'open' | 'close' | 'add' | 'remove' | 'history' | 'back' | 'restore' | 'import' | File | Item | number
        | { request: string } | { original: Item }
        | { create: 'notebook' | 'folder'; name: string; document: string }
        | { item: Item; patch: Parameters<Library['updateItem']>[2] }
    async function run(action: Action) {
        if (!access.current() || busy) return
        const reconnect = typeof action === 'object' && 'reconnect' in action
        if ((action === 'pair' || action === 'create' || reconnect) && !accepted &&
            ['https://api.weft.page', 'https://weft.page'].includes(access.scope.relay)) {
            requested = action
            terms?.showModal()
            return
        }
        requested = 'create'
        if (action === 'remove' && (pages.length < 2 || !confirm('Remove page ' + (index + 1) + ' from this notebook?'))) return
        busy = true
        error = ''
        const { scope, token, pair, current, signal } = access
        saving = !!canvas && !preview
        try {
            background?.stop.abort()
            if (editor && saving) await editor.save()
            saving = false
            await background?.task
            if (!current()) return
            if (action instanceof File || action === 'create') {
                const client = await load()
                const file = action instanceof File ? await client.readRecoveryFile(action) : undefined
                if (!current()) return
                if (pending && file !== pending.keyFile) throw Error()
                const opened = pending ?? await client.openBrowser(file, scope.relay, token, signal, scope.key, mode())
                if ('book' in opened) {
                    if (!current()) return opened.book.close()
                    session = opened
                    if ((await opened.book.pending()).length) status = 'Saved in this browser.'
                } else {
                    if (!current()) return opened.close()
                    if (action === 'create') pending = opened
                    else {
                        pending = undefined
                        library = opened
                        list()
                    }
                }
            } else if (action === 'import') {
                status = ''
                while (imports.length && current()) {
                    const next = imports[0]!
                    const issue = await importOne(next)
                    if (!current()) return
                    imports = imports.slice(1)
                    if (issue) error += '“' + next.file.name + '” ' + issue + ' '
                }
            } else if (action === 'keys') {
                managing = true
            } else if (reconnect) {
                const file = action.reconnect
                if (!library || file.size > 8192) throw Error()
                if (await library.refresh()) list()
                const updated = await library.reconnectTablet(await file.text(), pair)
                if (current()) profile = JSON.stringify(updated)
            } else if (action === 'pair') {
                if (library) {
                    if (await library.refresh()) list()
                } else await session!.book.pull()
                const device = await pair()
                if (!current()) return
                profile = JSON.stringify((library ?? session!).tabletProfile(device))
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
                const opened = await library!.open(action.document, mode())
                if (!current()) return opened.book.close()
                session = opened
                await readPage()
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
                pdf.close()
                clearTimeout(timer)
                if (library) {
                    status = ''
                    const { book } = session!
                    try {
                        if (mode() === 'local') waiting = (await book.pending()).length > 0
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
                await readPage(index, preview, preview.versions[action])
            } else if (action === 'sync' || action === 'history' || action === 'restore') {
                const { book } = session!
                const page = pages[index]!
                if (action === 'restore') await book.restorePage(page, preview!.parent, displayed)
                const held = mode() === 'local' && action === 'history' ? null : await book.syncEditor(undefined, AbortSignal.timeout(12_000))
                if (!current()) return
                if (action === 'history') {
                    const history = await book.editorHistory(page)
                    await readPage(undefined, history)
                } else if (canvas) await readPage()
                if (held) status = syncStatus(held)
            } else {
                await readPage(action === 'open' ? undefined : action)
            }
        } catch (cause) {
            if (session && canvas && !preview && !saving && displayed !== session.book.editorTip()) closeBook()
            else if (library && !canvas) closeBook()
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
                    return void showSync(action)
            }
            error = pending ? 'Choose the recovery key you just saved for this library.'
                : (cause as { status?: number })?.status === 423 ? 'Open this item on your tablet while it’s online to sync it.'
                : saving ? 'Couldn’t save this page. Try again before leaving.'
                : (cause as { name?: string })?.name === 'QuotaExceededError' ? 'This browser is out of space. Free some space and try again.'
                : cause instanceof Error && cause.message === 'Reconnect to open this document' ? 'Reconnect to open this document.'
                : action === 'import' ? !navigator.onLine ? 'Reconnect to import. Keep this tab open to retry.'
                    : (cause as { status?: number })?.status === 507 ? 'There isn’t enough storage for this import.'
                    : 'Couldn’t confirm the import. Check the file and your connection before retrying.'
                : typeof action === 'object' && 'original' in action ? 'Couldn’t download the original PDF.'
                : cause instanceof Error && cause.message === 'Missing PDF background' ? 'Open this document on your tablet and let it sync before you try again.'
                : cause instanceof Error && cause.message === 'Could not display this PDF page' ? 'Couldn’t display this PDF page.'
                : cause === 'Unsupported notebook catalogue' ? 'The browser editor needs a v2 notebook. Open this document on your tablet.'
                : mode() === 'local' && (action instanceof File || typeof action === 'object') ? 'Reconnect to open notes that aren’t on this device.'
                : action instanceof File ? 'Couldn’t verify this key with the current account.'
                : action === 'history' ? 'Couldn’t load history. Sync changes and try again.'
                : action === 'restore' ? 'Couldn’t confirm the restore. Go back and sync to see the latest version.'
                : action === 'back' ? 'Couldn’t reopen this page.'
                : action === 'sync' ? 'Couldn’t finish syncing. Try again.'
                : action === 'add' || action === 'remove' ? (canvas ? 'Couldn’t save the page list.' : 'Page list saved. Reopen the notebook.')
                : action === 'create' && (cause as { capacity?: boolean })?.capacity ? 'This Weft server is at capacity. Try again later.'
                : action === 'create' && (cause as { status?: number })?.status === 507 ? 'There isn’t enough storage to create a library.'
                : action === 'create' ? 'Couldn’t create a library.'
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
            if (action === 'import' && current()) list()
            if (library && !canvas) schedule(0)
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

{#snippet actions(item: Item)}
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
                <DropdownMenu.Item onSelect={() => { error = ''; editing = { kind: 'rename', item } }}>
                    <Pencil size={16} /> Rename
                </DropdownMenu.Item>
                <DropdownMenu.Item onSelect={() => { error = ''; editing = { kind: 'move', item } }}>
                    <FolderInput size={16} /> Move
                </DropdownMenu.Item>
                <DropdownMenu.Item onSelect={() => void run({ item, patch: { pinned: !item.metadata.pinned } })}>
                    {#if item.metadata.pinned}<PinOff size={16} /> Unpin{:else}<Pin size={16} /> Pin{/if}
                </DropdownMenu.Item>
            </DropdownMenu.Content>
        </DropdownMenu.Portal>
    </DropdownMenu.Root>
{/snippet}

<svelte:window ononline={() => { connected = true; schedule(0) }} onoffline={() => connected = false} ondragover={drop} ondrop={drop} ondragleave={e => { if (!e.relatedTarget) fileTarget = '' }} />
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
            {#if (library || session) && !access.localOnly}
                <DropdownMenu.Root>
                    <DropdownMenu.Trigger class="wf-nav cursor-pointer" id="library-settings">Settings</DropdownMenu.Trigger>
                    <DropdownMenu.Portal>
                        <DropdownMenu.Content class="wf-library-card-menu" align="end" sideOffset={6}>
                            {#if !access.localOnly}
                                <DropdownMenu.Item onSelect={() => window.open('/settings/keys', '_blank', 'noopener')}>Account &amp; access</DropdownMenu.Item>
                                {#if !managing && !profile}
                                    {#if policy?.free}
                                        <DropdownMenu.Item disabled={busy} onSelect={() => void showSync()}>Storage &amp; sync</DropdownMenu.Item>
                                    {/if}
                                    <DropdownMenu.Item disabled={busy} onSelect={() => void run('pair')}>Add tablet</DropdownMenu.Item>
                                    {#if library}
                                        <DropdownMenu.Item disabled={busy} onSelect={() => void run('keys')}>Manage keys</DropdownMenu.Item>
                                    {/if}
                                {/if}
                            {/if}
                        </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                </DropdownMenu.Root>
            {:else if !access.localOnly}
                <a href="/settings" class="wf-nav">Settings</a>
            {/if}
            {#if !access.localOnly}<button class="wf-nav cursor-pointer" onclick={leave}>Sign out</button>{/if}
        {/snippet}
    </SiteHeader>
{/if}

<dialog bind:this={syncDialog} class="wf-library wf-dialog wf-library-dialog text-sm" aria-labelledby="sync-title"
    onclose={() => { subject = undefined; syncError = '' }}>
    {#if selected?.availability === 'tablet'}
        <img class="mx-auto mb-4 mt-1" width="184" height="78" src={syncPaused} alt="" />
    {/if}
    <h3 id="sync-title" class="wrap-anywhere">{subject ? selected?.metadata.visibleName ?? subject.metadata.visibleName : 'Weft Free'}</h3>
    <div role="status">
        {#if !subject}
            <p>Open a file marked <strong>Not syncing</strong> on your tablet, or select it here and choose <strong>Request sync</strong>.</p>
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
    {#if syncError && selected?.availability === 'tablet' && connected && !access.localOnly}
        <p class="mt-2" role="alert">{syncError}</p>
    {/if}
    <div class="wf-dialog-actions items-center">
        {#if policy?.free && (!selected || selected.availability)}
            <a class="wf-link mr-auto max-[440px]:mb-1 max-[440px]:w-full" href="/docs/library#free-sync" target="_blank" rel="noopener">How Free sync works</a>
        {/if}
        <button bind:this={syncClose} class="wf-dialog-button" onclick={() => syncDialog?.close()}>Close</button>
        {#if !canvas && selected && !selected.availability}
            <button class="wf-dialog-button wf-library-dialog-primary" disabled={busy}
                onclick={() => { syncDialog?.close(); void run(selected!) }}>Open</button>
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
    <div class="wf-notebook fixed inset-0 z-[500] bg-gray-0" style="--wf-dock-width: 48px">
        <header class="wf-notebook-header px-2" aria-label="Encrypted notebook">
            <span bind:this={menuTarget} class="wf-header-menu"></span>
            {#if busy && !saving}
                <span class="text-xs text-gray-7" role="status">Working…</span>
            {:else if preview}
                <button class="wf-path-button" disabled={busy} onclick={() => run('back')}>Back</button>
                <select class="bg-transparent" aria-label="Page version" disabled={busy} value={displayed}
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
                </select>
                {#if displayed !== preview.versions[0] && !preview.matchesCurrent(displayed)}
                    {#if !preview.matchesPaper(canvas.journal.source)}
                        <span class="text-xs">This version uses a different page background.</span>
                    {:else if access.localOnly || !connected}
                        <span class="text-xs">Reconnect to restore this version.</span>
                    {:else if navigator.locks}
                        <button class="wf-path-button text-blue" disabled={busy} onclick={() => run('restore')}>Restore</button>
                    {:else}
                        <span class="text-xs">This browser can only preview versions.</span>
                    {/if}
                {/if}
            {:else}
                <button class="wf-path-button compact" disabled={busy} onclick={() => run('close')} aria-label="Close">
                    <X size={18} aria-hidden="true" class="sm:hidden" /><span class="max-sm:hidden">Close</span>
                </button>
                <select class="w-20 bg-transparent" aria-label="Page" disabled={busy} value={index}
                    onchange={event => {
                        const next = event.currentTarget.selectedIndex
                        event.currentTarget.selectedIndex = index
                        void run(next < pages.length ? next : next === pages.length ? 'add' : 'remove')
                    }}>
                    {#each pages as _, i}<option value={i}>Page {i + 1}</option>{/each}
                    {#if !canvas.journal.source}
                        <option value="add">Add page</option>
                        <option value="remove" disabled={pages.length === 1}>Remove page…</option>
                    {/if}
                </select>
                <button class="wf-path-button compact" disabled={busy} onclick={() => run('history')} aria-label="History">
                    <History size={18} aria-hidden="true" class="sm:hidden" /><span class="max-sm:hidden">History</span>
                </button>
                {#if active?.availability}
                    <button class="wf-path-button compact gap-1" disabled={busy} onclick={() => showSync(active)} aria-label={syncLabel(active)}>
                        {#if active.availability === 'tablet'}<CloudOff size={18} aria-hidden="true" />
                        {:else}<Cloud size={18} aria-hidden="true" />{/if}
                        <span class="max-sm:sr-only">{syncLabel(active)}</span>
                    </button>
                {:else if !access.localOnly}
                    <button class="wf-path-button compact" disabled={busy} onclick={() => run('sync')} aria-label="Sync">
                        <Cloud size={18} aria-hidden="true" class="sm:hidden" /><span class="max-sm:hidden">Sync</span>
                    </button>
                {/if}
                <span class="max-sm:fixed max-sm:left-3 max-sm:top-14 text-xs text-gray-7" aria-live="polite">
                    {error ? '' : pendingText ? 'Text hasn’t saved yet. Keep this page open and reconnect.'
                        : notice || (access.localOnly && status !== 'Saved in this browser.' ? 'Editing offline.'
                            : active?.availability && status === 'Synced with Weft.' ? '' : status)}
                    {#if active?.availability && !pendingText && !error && !notice}
                        <span class="sm:hidden bg-gray-0">{syncLabel(active)}</span>
                    {/if}
                </span>
            {/if}
        </header>
        <div inert={busy} translate="no" spellcheck="false" {...{ autocorrect: 'off', writingsuggestions: 'false' }} autocapitalize="off">
            {#key canvas}
                <Editor bind:this={editor} docId={session.document} pageId={pages[index]!} notebook={canvas} {menuTarget} />
            {/key}
        </div>
        {#if error}<p role="alert" class="fixed top-14 left-3 z-[500] bg-gray-0 p-2 text-sm text-red">{error}</p>{/if}
    </div>
{/if}
{#if managing && library}
    <section class="wf-library text-sm">
        <div class="wf-library-toolbar">
            <h1 class="wf-library-heading">Recovery key</h1>
        </div>
        <LibraryKeys {library} {download} current={access.signedIn}
            reconnect={async file => {
                managing = false
                await tick()
                await run({ reconnect: file })
            }}
            changed={next => { library = next; list() }}
            done={() => { managing = false; list(); schedule(0) }} />
    </section>
{:else if !canvas}
    <section class="wf-library text-sm">
        <dialog bind:this={terms} class="wf-dialog wf-library-dialog" aria-labelledby="terms-title"
            onclose={() => { requested = 'create'; schedule() }}>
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
                {#if library}
                    {#if path.length}
                        <button class={path.length === 1 ? 'wf-library-tool' : 'wf-library-ancestor'} aria-label="Back to Library"
                            disabled={busy} onclick={() => folder = ''}>
                            {#if path.length === 1}<ArrowLeft size={18} aria-hidden="true" />{:else}Library{/if}
                        </button>
                        {#each path.slice(0, -1) as part}
                            <ChevronRight size={17} strokeWidth={1.6} aria-hidden="true" />
                            <button class="wf-library-ancestor" disabled={busy} onclick={() => folder = part.id}>{part.name}</button>
                        {/each}
                        {#if path.length > 1}<ChevronRight size={17} strokeWidth={1.6} aria-hidden="true" />{/if}
                    {:else}
                        <a href="/" class="wf-library-tool" aria-label="Back to Home" data-tooltip="Back to Home">
                            <ArrowLeft size={18} aria-hidden="true" />
                        </a>
                    {/if}
                {/if}
                <h1 class="wf-library-title">{library ? path.at(-1)?.name ?? 'Library' : session ? 'Notebook' : 'Encrypted library'}</h1>
            </nav>
            {#if library || session || pending}
                <div class="flex flex-wrap items-center gap-4">
                    {#if library && !profile && !access.localOnly}
                        {#key folder}
                            <LibraryCreate disabled={busy} submit={(create, name, document) => run({ create, name, document })}>
                                {#snippet upload()}
                                    <label class="wf-library-tool" data-tooltip="Import PDF or .rm">
                                        <Upload size={16} aria-hidden="true" />
                                        <input class="sr-only" type="file" accept=".pdf,.rm" multiple aria-label="Import files"
                                            disabled={busy || !!imports.length}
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
                    {:else if pending}
                        <button class="wf-nav" onclick={() => access.lock()}>Cancel</button>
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
            <input hidden type="file" accept=".weft-key" bind:this={picker} onchange={e => {
                const file = e.currentTarget.files?.[0]
                e.currentTarget.value = ''
                if (file) void run(file)
            }} />
            {#if pending}
                <p class="max-w-md text-gray-7">Save your recovery key, then select the downloaded file to open your library. Keep a private copy. Weft can’t replace a lost key.</p>
                <div class="mt-5 flex flex-wrap items-center gap-5">
                    <button class={downloaded ? 'wf-link' : 'wf-library-action wf-library-action--primary cursor-pointer'} disabled={busy} onclick={() => {
                        download('library.weft-key', pending!.keyFile)
                        downloaded = true
                    }}>Save recovery key</button>
                    {#if downloaded}
                        <button class="wf-library-action wf-library-action--primary cursor-pointer" disabled={busy} onclick={() => picker?.click()}>Choose saved key</button>
                    {/if}
                </div>
            {:else}
                <p class="max-w-md text-gray-7">Choose a recovery key file to open your notes. Weft reads the key on this device.</p>
                <div class="mt-5 flex flex-wrap items-center gap-5">
                    <button class="wf-library-action wf-library-action--primary cursor-pointer" disabled={busy} onclick={() => picker?.click()}>Open with key</button>
                    {#if !access.localOnly}<button class="wf-link" disabled={busy} onclick={() => run('create')}>Create library</button>{/if}
                </div>
            {/if}
        {:else}
            {#if profile}
                <p class="mb-4 text-gray-7">
                    Keep <code>tablet.json</code> private. It contains your key and a tablet access token.
                    <a class="wf-link" href="/install" target="_blank" rel="noopener">Install over USB</a>
                </p>
            {/if}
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
                    <span hidden id="library-pinned">Pinned</span>
                    {#if folders.length}
                        <div class="wf-library-grid wf-library-folders">
                            {#each folders as item (item.document)}
                                <div class="wf-library-folder library-item">
                                    <button class="flex min-w-0 flex-1 items-center gap-2 self-stretch pl-3 text-left cursor-pointer"
                                        title={item.metadata.visibleName} aria-describedby={item.metadata.pinned ? 'library-pinned' : undefined}
                                        disabled={busy} onclick={() => folder = item.document}>
                                        <FolderClosed size={18} class="shrink-0" aria-hidden="true" />
                                        <span class="wf-library-folder-name">{item.metadata.visibleName}</span>
                                        {#if item.metadata.pinned}<Pin size={14} class="shrink-0" aria-hidden="true" />{/if}
                                    </button>
                                    {@render actions(item)}
                                </div>
                            {/each}
                        </div>
                    {/if}
                    <div class="wf-library-grid">
                        {#each notebooks as item (item.document)}
                            <div class="wf-library-card" data-pdf={item.kind === 'pdf' ? item.document : undefined}
                                data-drop-target={fileTarget === item.document}>
                                <button class="wf-library-card-link block w-full text-left cursor-pointer" disabled={busy}
                                    aria-describedby={item.metadata.pinned ? 'library-pinned' : undefined}
                                    onclick={() => item.availability ? showSync(item) : run(item)}>
                                    <span class="wf-library-cover relative block aspect-[3/4] overflow-hidden">
                                        <span class="wf-library-cover-placeholder" aria-hidden="true">
                                            {#if item.availability}<CloudOff size={28} strokeWidth={1.5} />
                                            {:else if item.kind === 'notebook'}<Notebook size={28} strokeWidth={1.5} />
                                            {:else}<FileText size={28} strokeWidth={1.5} />{/if}
                                        </span>
                                    </span>
                                    <span class="wf-library-card-title" title={item.metadata.visibleName}>{item.metadata.visibleName}</span>
                                    {#if item.availability}<span class="sr-only">{syncLabel(item)}</span>{/if}
                                </button>
                                <div class="wf-library-card-detail min-h-8">
                                    <div class="wf-library-card-meta">
                                        {#if item.metadata.pinned}<Pin size={14} class="shrink-0" aria-hidden="true" />{/if}
                                        {#if item.availability}
                                            <button class="cursor-pointer hover:underline" disabled={busy} onclick={() => showSync(item)}>{syncLabel(item)}</button>
                                        {:else}
                                            <span>{item.kind === 'pdf' ? 'PDF' : item.kind === 'epub' ? 'EPUB' : 'Notebook'}</span>
                                            {#if caption(item)}<span class="wf-library-card-caption">{caption(item)}</span>{/if}
                                        {/if}
                                    </div>
                                    {@render actions(item)}
                                </div>
                            </div>
                        {/each}
                    </div>
                {:else}
                    <p class="text-gray-7">{folder ? 'This folder is empty.' : access.localOnly ? 'No notes were saved in this browser.' : profile
                        ? 'Use this profile with the Weft companion. Your notebooks will appear here as they sync.'
                        : 'Create a notebook or add a tablet to sync your notes.'}</p>
                {/if}
            {:else}
                <div class="flex flex-wrap gap-4">
                    <button class="wf-link" disabled={busy} onclick={() => run('open')}>Open notebook</button>
                    {#if !access.localOnly}<button class="wf-link" disabled={busy} onclick={() => run('sync')}>Sync changes</button>{/if}
                </div>
            {/if}
        {/if}
        {#if editing?.kind === 'revise' && library}
            <PdfRevision {library} {access} file={editing.file} original={card(editing.item)} close={() => { list(); dismiss() }} />
        {:else if editing && editing.kind !== 'revise'}
            {@const item = editing.item}
            <LibraryDialog action={{ kind: editing.kind, doc: card(item) }} docs={cards} {busy} {error}
                close={dismiss} rename={name => run({ item, patch: { name } })} move={parent => run({ item, patch: { parent } })} />
        {:else if error}
            <p role="alert" class="mt-3 text-red">{error}</p>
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
    .library-item { gap: 0; padding: 0 4px 0 0; }
    @media (max-width: 479px) {
        .wf-library-ancestor { font-size: 14px; }
        .wf-library-heading:has(.wf-library-ancestor) { row-gap: 4px; }
        .wf-library-title { width: 100%; }
    }
</style>
