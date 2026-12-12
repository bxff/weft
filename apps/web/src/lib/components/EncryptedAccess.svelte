<script lang="ts">
    import type { accessFor } from '$lib/keys'
    import Editor from '../Editor.svelte'
    import type { NotebookPage } from '../tldraw/controller'
    import { onDestroy } from 'svelte'

    type Files = { keyFile: string; profile?: string }
    type PageHistory = { parent: string; versions: string[] }
    type Session = {
        document: string
        keyFile: string
        tabletProfile(token: string): unknown
        book: {
            pull(): Promise<void>
            pending(): Promise<string[]>
            editorTip(): string
            saveOrder(parent: string, pages: string[], change: { add: string } | { retire: string }): Promise<string>
            pages(tip: string): Promise<string[]>
            editorHistory(page: string): Promise<PageHistory>
            restorePage(page: string, parent: string, source: string): Promise<string>
            editorPage(page: string, preview?: string): Promise<NotebookPage['journal']>
            read(tip: string, key: string): Promise<Uint8Array | undefined>
            syncEditor(): Promise<string[]>
            close(): void
        }
    }
    type Client = {
        enroll(relay: string, document: string, pair: () => Promise<string>): Promise<Files>
        openBrowser(file: string, relay: string, token: () => Promise<string>, signal: AbortSignal, account: string): Promise<Session>
    }
    const load = Object.values(import.meta.glob<Client>('../../../../../device/target/revisions/client.mjs')).at(0)
    let { access, refresh }: { access: ReturnType<typeof accessFor>; refresh: () => Promise<void> } = $props()
    let notebook = $state('')
    let picker = $state<HTMLInputElement>()
    let files = $state.raw<Files>()
    let busy = $state(false)
    let error = $state('')

    let session = $state.raw<Session>()
    let pages = $state<string[]>([])
    let index = $state(0)
    let displayed = $state('')
    let preview = $state.raw<PageHistory>()
    let canvas = $state.raw<NotebookPage>()
    let editor = $state.raw<ReturnType<typeof Editor>>()
    let status = $state('')

    onDestroy(() => session?.book.close())

    function done() {
        session?.book.close()
        session = files = undefined
        pages = []
        index = 0
        notebook = error = status = ''
    }

    async function readPage(requested?: number, history?: PageHistory, version?: string) {
        const book = session!.book
        const order = await book.pages(history?.parent ?? book.editorTip())
        const next = requested ?? Math.max(0, order.indexOf(pages[index]!))
        const page = order[next]
        if (!page) throw Error()
        const journal = await book.editorPage(page, version ?? history?.versions[0])
        if (!access.current()) return
        let assetRevision = journal.revision
        preview = history
        displayed = journal.revision
        index = next
        pages = order
        const view: NotebookPage = {
            preview: !!history,
            current: access.current,
            asset: name => book.read(assetRevision, page + '/' + name),
            status: message => { if (canvas === view) status = message },
            journal: {
                ...journal,
                async commit(parent, ops, photo) {
                    const saved = await journal.commit(parent, ops, photo)
                    assetRevision = saved.revision
                    if (canvas === view && saved.revision !== parent) {
                        displayed = saved.revision
                        status = 'Saved in this browser.'
                    }
                    return saved
                },
            },
        }
        canvas = view
    }

    type Action = 'create' | 'sync' | 'open' | 'close' | 'pair' | 'add' | 'remove' | 'history' | 'back' | 'restore' | File | number
    async function run(action: Action) {
        if (!load || !access.current() || busy) return
        if (action === 'remove' && (pages.length < 2 || !confirm('Remove page ' + (index + 1) + ' from this notebook?'))) return
        busy = true
        error = ''
        const { scope, token, pair, current, signal } = access
        let saving = !!canvas && !preview
        try {
            if (editor && saving) await editor.save()
            saving = false
            if (!current()) return
            if (action instanceof File) {
                if (action.size > 4096) throw Error()
                const opened = await (await load()).openBrowser(await action.text(), scope.relay, token, signal, scope.key)
                if (!current()) return opened.book.close()
                session = opened
                files = { keyFile: opened.keyFile }
                if ((await opened.book.pending()).length) status = 'Saved in this browser.'
            } else if (action === 'create') {
                files = await (await load()).enroll(scope.relay, notebook.trim(), pair)
            } else if (action === 'pair') {
                await session!.book.pull()
                const profile = session!.tabletProfile(await pair())
                files = { keyFile: session!.keyFile, profile: JSON.stringify(profile) }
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
                files = { keyFile: session!.keyFile }
            } else if (action === 'back') {
                await readPage()
            } else if (preview && typeof action === 'number') {
                await readPage(index, preview, preview.versions[action])
            } else if (action === 'sync' || action === 'history' || action === 'restore') {
                const { book } = session!
                const page = pages[index]!
                if (action === 'restore') await book.restorePage(page, preview!.parent, displayed)
                const held = await book.syncEditor()
                if (!current()) return
                files = { keyFile: session!.keyFile }
                if (action === 'history') {
                    const history = await book.editorHistory(page)
                    await readPage(undefined, history)
                } else if (canvas) await readPage()
                status = held.length ? (held.length === 1 ? 'One version is' : held.length + ' versions are') + ' still saved separately.'
                    : 'Synced with Weft.'
            } else {
                await readPage(action === 'open' ? undefined : action)
            }
            if (files?.profile && current()) await refresh()
        } catch {
            error = saving ? 'Couldn’t save this page. Try again before leaving.'
                : action instanceof File ? 'Couldn’t verify this key with the current account.'
                : action === 'history' ? 'Couldn’t load history. Sync changes and try again.'
                : action === 'restore' ? 'Couldn’t confirm the restore. Go back and sync to see the latest version.'
                : action === 'back' ? 'Couldn’t reopen this page.'
                : action === 'sync' ? 'Couldn’t finish syncing. Try again.'
                : action === 'add' || action === 'remove' ? (canvas ? 'Couldn’t save the page list.' : 'Page list saved. Reopen the notebook.')
                : action === 'open' || typeof action === 'number' ? 'Couldn’t open this page.' : 'Couldn’t create the tablet profile.'
        } finally {
            busy = false
        }
    }

    function download(name: string, contents: string) {
        if (!access.current()) return
        const link = document.createElement('a')
        link.href = URL.createObjectURL(new Blob([contents], { type: 'application/octet-stream' }))
        link.download = name
        link.click()
        setTimeout(() => URL.revokeObjectURL(link.href), 1000)
    }
</script>

{#if load}
    {#if canvas && session}
        <div class="wf-notebook fixed inset-0 z-[500] bg-gray-0" style="--wf-dock-width: 48px">
            <header class="wf-notebook-header px-2" aria-label="Encrypted notebook">
                {#if preview}
                    <button class="wf-path-button" disabled={busy} onclick={() => run('back')}>Back</button>
                    <select class="bg-transparent" aria-label="Page version" disabled={busy} value={displayed}
                        onchange={event => {
                            const next = event.currentTarget.selectedIndex
                            event.currentTarget.value = displayed
                            void run(next)
                        }}>
                        {#each preview.versions as id, i}
                            <option value={id}>{i === 0 ? 'Current version' : 'Version ' + (preview.versions.length - i)}</option>
                        {/each}
                    </select>
                    {#if displayed !== preview.versions[0]}
                        {#if navigator.locks}
                            <button class="wf-path-button text-blue" disabled={busy} onclick={() => run('restore')}>Restore</button>
                        {:else}
                            <span class="text-xs">This browser can only preview versions.</span>
                        {/if}
                    {/if}
                {:else}
                    <button class="wf-path-button" disabled={busy} onclick={() => run('close')}>Close</button>
                    <select class="w-20 bg-transparent" aria-label="Page" disabled={busy} value={index}
                        onchange={event => {
                            const next = event.currentTarget.selectedIndex
                            event.currentTarget.selectedIndex = index
                            void run(next < pages.length ? next : next === pages.length ? 'add' : 'remove')
                        }}>
                        {#each pages as _, i}<option value={i}>Page {i + 1}</option>{/each}
                        <option value="add">Add page</option>
                        <option value="remove" disabled={pages.length === 1}>Remove page…</option>
                    </select>
                    <button class="wf-path-button" disabled={busy} onclick={() => run('history')}>History</button>
                    <button class="wf-path-button" disabled={busy} onclick={() => run('sync')}>Sync</button>
                    <span class="max-sm:fixed max-sm:left-3 max-sm:top-14 text-xs text-gray-7" aria-live="polite">{error ? '' : status}</span>
                {/if}
            </header>
            <div inert={busy} translate="no" spellcheck="false" {...{ autocorrect: 'off', writingsuggestions: 'false' }} autocapitalize="off">
                {#key canvas}
                    <Editor bind:this={editor} docId={session.document} pageId={pages[index]!} notebook={canvas} />
                {/key}
            </div>
            {#if error}<p role="alert" class="fixed top-14 left-3 z-[500] bg-gray-0 p-2 text-sm text-red">{error}</p>{/if}
        </div>
    {/if}
    <details hidden={!!canvas} class="mt-6 max-w-xl text-sm text-gray-b">
        <summary class="cursor-pointer">Encrypted notebooks · Preview</summary>
        {#if files}
            <p class="mt-3 text-gray-7" aria-live="polite">
                {#if files.profile}
                    Keep the recovery key somewhere safe. The profile holds the same key and a tablet access token. Set its permissions to 0600 on the tablet.
                {:else}
                    {status || 'Key verified.'}
                {/if}
            </p>
            <div class="mt-3 flex flex-wrap gap-4">
                {#if !files.profile}
                    <button class="wf-link" disabled={busy} onclick={() => run('open')}>Open notebook</button>
                    <button class="wf-link" disabled={busy} onclick={() => run('sync')}>Sync changes</button>
                {/if}
                <button class="wf-link" disabled={busy} onclick={() => download('notebook.weft-key', files!.keyFile)}>Save recovery key</button>
                {#if files.profile}
                    <button class="wf-link" onclick={() => download('tablet.json', files!.profile!)}>Save tablet profile</button>
                {/if}
                <button disabled={busy} onclick={done}>Done</button>
            </div>
            {#if !files.profile}
                <p class="mt-3 text-gray-7">A new tablet can download this notebook. If it already has a copy, the two must match.</p>
                <button class="wf-link mt-2" disabled={busy} onclick={() => run('pair')}>Add tablet</button>
            {/if}
        {:else}
            <p class="mt-3 text-gray-7">Use a separate test library. This profile syncs one notebook and leaves existing Weft copies unchanged.</p>
            <form class="mt-3 flex flex-wrap items-center gap-3" onsubmit={e => { e.preventDefault(); void run('create') }}>
                <input aria-label="Notebook ID" placeholder="Notebook ID" title="Enter a notebook UUID" pattern={'[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}'} class="w-72 rounded border border-gray-3 bg-gray-0 px-3 py-2" bind:value={notebook} disabled={busy} />
                <button class="wf-link" disabled={busy || !notebook.trim()}>Create profile</button>
            </form>
            <input hidden type="file" accept=".weft-key" bind:this={picker} onchange={e => {
                const file = e.currentTarget.files?.[0]
                e.currentTarget.value = ''
                if (file) void run(file)
            }} />
            <button class="wf-link mt-3" disabled={busy} onclick={() => picker?.click()}>Check a recovery key</button>
        {/if}
        {#if error && !canvas}<p role="alert" class="mt-2 text-red">{error}</p>{/if}
    </details>
{/if}
