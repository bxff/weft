<script lang="ts">
    import { syncUpdate } from '../../../../../device/revisions/offline'
    import { onMount, untrack } from 'svelte'
    import { ChevronLeft, ChevronRight, Cloud, Eye, Pencil } from '@lucide/svelte'
    import type { ShareKey } from '../../../../../device/revisions/branches'
    import type { Notebook } from '../../../../../device/revisions/client'
    import type { NotebookPage } from '../tldraw/controller'
    import Editor from '../Editor.svelte'
    import { NotebookPdf } from '../pdf-render'
    import NotebookHeader from '../components/NotebookHeader.svelte'
    import { pageView } from './page'
    import { embedPresentation } from './link'
    import GuestDownloads from './GuestDownloads.svelte'
    import { downloadBytes } from '../download'
    import { recoverOnDenial, type GuestRecovery, type GuestEdit } from '../../../../../device/revisions/guest-recovery'

    let props: {
        book: Notebook
        share: ShareKey
        embed: ShareKey['role'] | undefined
        startPage?: string
        signal: AbortSignal
        failed: (reason: 'denied' | 'open' | 'embed', copies?: GuestRecovery) => void
    } = $props()

    // The parent keys this component by session. A sync finishing after
    // revocation must observe this session's aborted signal after unmount.
    const { book, share, embed, startPage, signal, failed } = untrack(() => ({ ...props }))
    const viewer = $derived(share.role === 'view')
    let fitPage = $state(false)
    let live = $state(false)
    let scope: 'page' | 'all' | undefined
    const pdf = new NotebookPdf()
    const tools: NonNullable<NotebookPage['tools']> = {}
    const edited = new Map<string, GuestEdit>()
    let editor = $state.raw<ReturnType<typeof Editor>>()
    let canvas = $state.raw<NotebookPage>()
    let menuTarget = $state<HTMLSpanElement>()
    let pages = $state.raw<string[]>([])
    let names = $state.raw<Record<string, string>>({})
    let index = $state(0)
    let busy = $state(false)
    let blocked = $state(false)
    let closing = $state.raw<AbortController>()
    let recovery = $state.raw<GuestRecovery>([])
    let draftText = $state<string>()
    let priorText = $state.raw<{ text: string; remove(): Promise<void> }[]>([])
    let copiesEpoch = 0
    let ready = $state(false)
    let status = $state('')
    let pendingShapes = $state(false)
    let warning = $state('')
    let displayed = ''
    let timer: ReturnType<typeof setTimeout>
    let opening: ReturnType<typeof setTimeout>
    let exchange: Promise<void> | undefined
    let life: AbortController | undefined

    export async function save() {
        if (!viewer) await editor?.save()
    }

    function schedule(delay = 5000) {
        clearTimeout(timer)
        if (signal.aborted || blocked) return
        timer = setTimeout(() => {
            if (!ready || busy || document.hidden || !navigator.onLine || exchange) return schedule()
            exchange = sync().finally(() => {
                exchange = undefined
                schedule()
            })
        }, delay)
    }

    async function read(id?: string, tip = viewer && displayed || book.editorTip()) {
        const epoch = copiesEpoch
        const nav = await book.navigation(tip)
        if (embed || !displayed && !id) {
            // Presentation hints come from the shared, verified catalogue.
            // Query parameters alone can never change the grant or scope.
            const content = await book.read(tip, 'content')
            if (signal.aborted) return
            if (!content) throw Error('Missing catalogue')
            const data = JSON.parse(new TextDecoder().decode(content))
            const presentation = embedPresentation(data, nav.pages, book.main.log.count())
            if (embed) {
                if (!presentation || share.role !== embed) return failed('embed')
                const { mode, scope: nextScope } = presentation
                if (scope && (scope !== nextScope || live !== (mode === 'live')) ||
                    scope === 'page' && pages[0] !== nav.pages[0]) return failed('embed')
                if (viewer) {
                    const keys = book.main.keys(tip)
                    if (mode === 'edit' || keys.length !== 2 || !keys.includes('pdf')) return failed('embed')
                } else if (mode !== 'edit' || data.fileType !== 'notebook') return failed('embed')
                scope = nextScope
                live = mode === 'live'
            }
            if (presentation && !displayed && !id) id = presentation.start
        }
        const selected = id && nav.pages.includes(id) ? id : nav.pages[0]
        if (!selected) throw Error('No shared pages')
        const journal = await book.editorPage(selected, viewer ? tip : undefined)
        const next = new AbortController()
        const active = AbortSignal.any([signal, next.signal])
        let version = journal.revision
        const load = (key: string, request?: AbortSignal) => book.read(version, key, request)
        const view = await pageView(selected, journal, load, pdf, active, viewer,
            () => load('templates'))
        if (signal.aborted || blocked) return
        if (embed === 'view' && !view.paper) return failed('embed')
        view.assetFingerprint = name => book.fileFingerprint(version, selected + '/' + name)
        const draft = viewer ? undefined : book.localText(selected)
        // A link change or pagehide may clear copies before the local read
        // resolves. A later mount must check its own page and authorization.
        const current = () => !active.aborted && !blocked && epoch === copiesEpoch && canvas === view
        view.ready = () => {
            if (!active.aborted) {
                clearTimeout(opening)
                ready = true
                schedule(0)
                if (draft && current()) void draft.prior().then(copies => {
                    if (current()) priorText = copies
                }).catch(() => {
                    if (current()) warning = 'Couldn’t check this browser for unsaved text.'
                })
            }
        }
        view.hiddenShapes = shapes => {
            if (!active.aborted && shapes.length) warning = 'Some shapes can’t be displayed.'
        }
        if (draft) {
            view.sharedEditor = true
            view.tools = tools
            view.camera = nav.camera(selected)
            view.pendingText = async text => {
                if (active.aborted) throw Error('Page closed')
                await draft.save(text)
            }
            view.committed = revision => {
                if (active.aborted) return
                edited.set(selected, { revision, number: index + 1 })
                displayed = version = revision
                status = 'Saved in this browser.'
                schedule(500)
            }
            view.pendingShapes = pending => { if (!active.aborted) pendingShapes = pending }
            view.status = update => {
                if (active.aborted) return
                status = update === 'saving' ? 'Saving…' : update === 'saved' ? 'Saved in this browser.'
                    : 'Couldn’t save this edit. Keep this page open and try again.'
            }
        }
        life?.abort()
        life = next
        displayed = version
        pages = nav.pages
        names = nav.names
        index = pages.indexOf(selected)
        priorText = []
        warning = ''
        ready = false
        pendingShapes = false
        canvas = view
        clearTimeout(opening)
        opening = setTimeout(() => failed('open'), 30_000)
    }

    async function jump(to: number | 'add' | 'remove') {
        if (busy || blocked || !ready || typeof to !== 'number' || !pages[to]) return
        busy = true
        try {
            await save()
            await exchange
            if (!signal.aborted && !blocked) await read(pages[to])
        } catch {
            status = 'Couldn’t switch pages. Check your changes and try again.'
        } finally { busy = false }
    }

    export function forgetCopies() {
        copiesEpoch++
        priorText = []
        closing?.abort()
        closing = undefined
        draftText = undefined
        recovery = []
    }

    function downloadText(text?: string) {
        if (text && !signal.aborted) downloadBytes(new TextEncoder().encode(text), 'unsaved-text.txt', 'text/plain;charset=utf-8')
    }

    async function forgetText() {
        if (blocked || signal.aborted || !confirm('Delete unsaved text for this page from this browser?')) return
        const copies = priorText
        try {
            await Promise.all(copies.map(copy => copy.remove()))
            if (copies === priorText) priorText = []
        } catch {
            if (copies === priorText) warning = 'Couldn’t remove the local copy.'
        }
    }

    async function retire() {
        if (closing || signal.aborted) return
        blocked = true
        forgetCopies()
        const attempt = closing = new AbortController()
        clearTimeout(timer)
        clearTimeout(opening)
        const active = AbortSignal.any([signal, attempt.signal])
        const result = await recoverOnDenial(book, edited, active, save)
        if (!result || active.aborted) return
        if (result.saved) return failed('denied', result.copies)
        if (!viewer) draftText = editor?.guestTextDraft()
        recovery = result.copies
        closing = undefined
    }

    async function sync() {
        const previous = displayed
        try {
            const timeout = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
            await book.exchangeEditor(undefined, timeout)
            if (signal.aborted || blocked || busy || displayed !== previous) return
            // Read-only sessions have no active writer to adopt a new
            // editor head. Replace their immutable preview directly.
            const target = viewer ? book.editorTip() : book.editorUpdate()
            if (target && target !== previous) {
                if (embed === 'view' && !live) return failed('embed')
                if (!viewer && editor?.idleNotebook()?.localRevision !== previous) return
                busy = true
                try {
                    if (!viewer) await book.adoptEditor(previous, target, book.editorRepair)
                    await read(pages[index], target)
                } catch {
                    // After an adoption, never let the previous canvas accept
                    // new input if the replacement page failed to render.
                    if (!signal.aborted && previous !== book.editorTip()) failed('open')
                    else status = 'Couldn’t load the latest changes. Retrying…'
                    return
                } finally { busy = false }
            }
            if (!signal.aborted && (viewer || editor?.idleNotebook()?.localRevision === displayed))
                status = embed === 'view' ? navigator.onLine ? '' : 'Offline.' : 'Synced.'
        } catch (cause) {
            if (signal.aborted) return
            const code = (cause as { status?: number })?.status
            if (code === 401 || code === 403 || code === 404) return retire()
            status = code === 426 ? syncUpdate
                : code === 507 ? 'Shared storage is full. Your changes stay in this browser.'
                : viewer ? 'Waiting to reconnect.' : 'Sync paused. Saved changes stay in this browser.'
        }
    }

    onMount(() => {
        const events = new AbortController()
        signal.addEventListener('abort', forgetCopies, { signal: events.signal })
        const wake = () => schedule(0)
        const offline = () => {
            status = viewer ? 'Offline.' : 'Offline. Changes stay in this browser until you reconnect.'
        }
        window.addEventListener('online', wake, { signal: events.signal })
        window.addEventListener('offline', offline, { signal: events.signal })
        window.addEventListener('focus', wake, { signal: events.signal })
        document.addEventListener('visibilitychange', wake, { signal: events.signal })
        opening = setTimeout(() => failed('open'), 30_000)
        void read(startPage).catch(() => { if (!signal.aborted) failed('open') })
        return () => {
            forgetCopies()
            clearTimeout(opening)
            clearTimeout(timer)
            events.abort()
            life?.abort()
            pdf.close()
        }
    })
</script>

{#if embed === 'view'}
    <main class="wf-notebook fixed inset-0 flex flex-col overflow-hidden rounded-lg border border-gray-3 bg-gray-0">
        <header class="flex flex-wrap items-center gap-2 border-b border-gray-3 bg-gray-1 px-3 py-1 text-sm">
            <Eye size={15} aria-hidden="true" /><span class="font-medium">View only</span>
            <span class="text-xs text-gray-8">{live ? 'Updates when the owner syncs' : 'Later edits aren’t shown'}</span>
            <span aria-live="polite">{status}</span>
            {#if ready}
                <div class="ml-auto flex items-center gap-1">
                    {#if pages.length > 1}
                        <button class="wf-editor-icon" aria-label="Previous page" disabled={busy || !index}
                            onclick={() => jump(index - 1)}><ChevronLeft size={16} /></button>
                        <span aria-live="polite">{index + 1} / {pages.length}</span>
                        <button class="wf-editor-icon" aria-label="Next page" disabled={busy || index === pages.length - 1}
                            onclick={() => jump(index + 1)}><ChevronRight size={16} /></button>
                    {/if}
                    <button class="wf-path-button text-blue" onclick={() => fitPage = !fitPage}>
                        {fitPage ? 'Fit width' : 'Fit page'}
                    </button>
                </div>
            {/if}
        </header>
        <div class="min-h-0 flex-1 overflow-auto">
            {#if canvas?.paper}
                {#key canvas}
                    <img src={canvas.paper.data} alt="Shared notebook page" class="w-full object-contain" class:h-full={fitPage}
                        onload={() => canvas?.ready?.()} onerror={() => failed('open')} />
                {/key}
            {:else}
                <p class="p-4 text-center" role="status">Opening this page…</p>
            {/if}
        </div>
    </main>
{:else}
<div class="wf-notebook fixed inset-0 bg-gray-0" style:--wf-dock-width={viewer ? '0px' : '48px'}>
    {#if blocked}
        <div class="fixed inset-0 z-[12000] grid place-items-center overflow-y-auto bg-gray-0 p-6">
            <div class="max-w-sm">
                {#if closing}
                    <p role="status">Closing this branch…</p>
                {:else}
                    {#if draftText}
                        <p role="alert">Access ended with an unresolved text draft. Page downloads exclude it. Copy the full draft or save it as plain text before leaving.</p>
                        <textarea class="wf-dialog-input mt-3 w-full" rows="4" readonly spellcheck="false" autocomplete="off"
                            aria-label="Unsaved text draft" value={draftText} onfocus={event => event.currentTarget.select()}></textarea>
                        <button class="wf-dialog-button mt-2" onclick={() => downloadText(draftText)}>Download unsaved text (.txt)</button>
                    {:else}
                        <p role="alert">Access ended before this browser could save your last edit. Downloads exclude that edit. Keep this tab open and retry.</p>
                    {/if}
                    <button class="wf-dialog-button mt-4" onclick={retire}>Retry local save</button>
                    <GuestDownloads {recovery} />
                {/if}
            </div>
        </div>
    {/if}
    <header class="wf-notebook-header" aria-label="Shared notebook" inert={blocked}>
        <span bind:this={menuTarget} class="wf-header-menu"></span>
        <span class="flex shrink-0 items-center gap-1.5 px-2 text-xs">
            {#if viewer}<Eye size={15} />View only{:else}<Pencil size={15} />Can edit{/if}
        </span>
        {#if canvas}
            {#if embed === 'edit' && pages.length === 1}
                <span class="truncate text-sm">Shared branch</span>
            {:else}
                <NotebookHeader {pages} {names} {index} title={viewer ? 'Shared notebook' : 'Shared branch'} busy={busy || !ready || blocked}
                    notebook={false} {jump} />
            {/if}
            <button class="wf-editor-icon" disabled={busy || !ready || blocked} aria-label="Sync" onclick={() => schedule(0)}>
                <Cloud size={17} />
            </button>
        {/if}
        <span class="max-sm:fixed max-sm:top-14 max-sm:left-3 px-2 text-xs text-gray-7" aria-live="polite">
            {#if !viewer && !blocked && priorText.length}
                <button class="wf-link" disabled={busy || !ready}
                    onclick={() => downloadText(priorText.map(copy => copy.text).join('\n\n'))}>Download unsaved text (.txt)</button>
                <button class="wf-link mx-2" disabled={busy || !ready} onclick={forgetText}>Delete local copy</button>
            {/if}
            {pendingShapes && (status === 'Saved in this browser.' || status === 'Synced.') ? 'Saving…' : status} {warning}
        </span>
    </header>
    {#if canvas}
        <div inert={busy || blocked} translate="no" spellcheck="false" autocapitalize="off">
            {#key canvas}
                <Editor bind:this={editor} docId={share.stream} pageId={pages[index]!} notebook={canvas}
                    {menuTarget} failed={() => failed('open')} />
            {/key}
        </div>
    {:else}
        <p class="wf-editor-opening" role="status">Opening this page…</p>
    {/if}
</div>
{/if}
