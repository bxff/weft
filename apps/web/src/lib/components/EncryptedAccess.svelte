<script lang="ts">
    import type { accessFor } from '$lib/keys'
    import { beforeNavigate } from '$app/navigation'
    import { onDestroy } from 'svelte'

    type Files = { keyFile: string; profile?: string }
    type Session = {
        keyFile: string
        tabletProfile(token: string): unknown
        book: {
            pull(): Promise<void>
            pending(): Promise<string[]>
            editorTip(): string
            pages(tip: string): Promise<string[]>
            text(tip: string, page: string): Promise<string>
            saveText(tip: string, page: string, draft: string): Promise<string>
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
    let tip = $state('')
    let draft = $state('')
    let saved = $state('')
    let dirty = $derived(draft !== saved)
    let status = $state('')

    beforeNavigate(nav => {
        if (dirty && (nav.willUnload || !confirm('Discard unsaved text?'))) nav.cancel()
    })
    onDestroy(() => session?.book.close())

    function done() {
        if (dirty && !confirm('Discard unsaved text?')) return
        session?.book.close()
        session = files = undefined
        pages = []
        notebook = error = status = draft = saved = tip = ''
    }

    async function readPage(requested?: number) {
        const book = session!.book
        const revision = book.editorTip()
        const order = await book.pages(revision)
        index = requested ?? Math.max(0, order.indexOf(pages[index]!))
        pages = order
        tip = saved = draft = ''
        const text = await book.text(revision, pages[index]!)
        if (!access.current()) return
        draft = saved = text
        tip = revision
    }

    async function run(action: 'create' | 'sync' | 'save' | 'pair' | File | number) {
        if (!load || !access.current() || busy || (dirty && action !== 'save')) return
        busy = true
        error = ''
        const { scope, token, pair, current, signal } = access
        try {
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
            } else if (action === 'save') {
                tip = await session!.book.saveText(tip, pages[index]!, draft)
                saved = draft
                status = 'Saved in this browser.'
            } else if (action === 'sync') {
                const held = await session!.book.syncEditor()
                files = { keyFile: session!.keyFile }
                if (pages.length) await readPage()
                status = held.length ? (held.length === 1 ? 'One version is' : held.length + ' versions are') + ' still saved separately.'
                    : 'Synced with Weft.'
            } else {
                await readPage(action)
            }
            if (files?.profile && current()) await refresh()
        } catch {
            error = action instanceof File ? 'Couldn’t verify this key with the current account.'
                : action === 'save' ? 'Couldn’t save. Copy your text before reopening the notebook.'
                : action === 'sync' ? 'Couldn’t finish syncing. Try again.'
                : typeof action === 'number' ? 'Couldn’t read device text on this page.' : 'Couldn’t create the tablet profile.'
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
    <details class="mt-6 max-w-xl text-sm text-gray-b">
        <summary class="cursor-pointer">Encrypted notebooks · Preview</summary>
        {#if files}
            <p class="mt-3 text-gray-7" aria-live="polite">
                {#if files.profile}
                    Keep the recovery key somewhere safe. The profile holds the same key and a tablet access token. Set its permissions to 0600 on the tablet.
                {:else}
                    {dirty ? 'Unsaved changes' : status || 'Key verified.'}
                {/if}
            </p>
            {#if pages.length && !files.profile}
                <select class="mt-3 bg-gray-0" aria-label="Page" disabled={busy || dirty} value={index}
                    onchange={event => run(event.currentTarget.selectedIndex)}>
                    {#each pages as _, i}<option value={i}>Page {i + 1}</option>{/each}
                </select>
                {#if tip}
                    <textarea class="mt-2 block w-full rounded border border-gray-3 bg-gray-0 p-3 text-base"
                        rows="9" aria-label="Device text" translate="no" spellcheck="false" autocomplete="off" {...{ autocorrect: 'off', writingsuggestions: 'false' }}
                        autocapitalize="off" maxlength={32768} disabled={busy} bind:value={draft}></textarea>
                {/if}
            {/if}
            <div class="mt-3 flex flex-wrap gap-4">
                {#if !files.profile}
                    {#if !pages.length}
                        <button class="wf-link" disabled={busy} onclick={() => run(0)}>Edit device text</button>
                    {:else if dirty}
                        <button class="wf-link" disabled={busy} onclick={() => run('save')}>Save locally</button>
                    {/if}
                    <button class="wf-link" disabled={busy || dirty} onclick={() => run('sync')}>Sync changes</button>
                {/if}
                <button class="wf-link" disabled={busy} onclick={() => download('notebook.weft-key', files!.keyFile)}>Save recovery key</button>
                {#if files.profile}
                    <button class="wf-link" onclick={() => download('tablet.json', files!.profile!)}>Save tablet profile</button>
                {/if}
                <button disabled={busy} onclick={done}>Done</button>
            </div>
            {#if !files.profile && !pages.length}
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
        {#if error}<p role="alert" class="mt-2 text-red">{error}</p>{/if}
    </details>
{/if}
