<script lang="ts">
    import { onMount, untrack } from 'svelte'
    import type { Library } from '../../../../../device/revisions/client'
    import { catalogue, indexPages, searchLibrary, type Index, type Item } from '$lib/library-search'
    import { folderPath, type Card } from './LibraryDialog.svelte'

    let { library, entries, cards, online, busy, visit, close, search }: {
        library: Library
        entries: Map<string, Item>
        cards: Card[]
        online: boolean
        busy: boolean
        visit: (item: Item, page?: string) => void
        close: () => void
        search: { query: string; tag: string; kind: string; index: Index }
    } = $props()

    let input: HTMLInputElement
    onMount(() => { input.focus() })
    const index = $derived(catalogue(entries, search.index))
    const matches = $derived(searchLibrary(index, search.query, search.tag, search.kind))
    const books = $derived([...entries.values()].filter(item => item.kind !== 'folder' && !item.availability))
    const versions = $derived(books.map(item => item.document + item.listingRevision).sort().join())
    const complete = $derived(books.filter(item => {
        const saved = search.index.get(item.document)
        return saved?.revision === item.listingRevision && !saved.partial
    }).length)
    let running = $state(false)
    let skipped = $state(0)
    let stop: AbortController | undefined

    // Polling replaces the list even when nothing changed. Re-index only
    // on revision changes. Network reads always require an explicit click.
    $effect(() => {
        void versions
        void online
        untrack(() => start(false))
        return () => stop?.abort()
    })

    function start(remote: boolean) {
        const request = new AbortController()
        stop?.abort()
        stop = request
        const cache = search.index
        for (const [id, row] of cache) {
            const file = entries.get(id)
            if (!file || file.availability || file.listingRevision !== row.revision) cache.delete(id)
        }
        running = true
        skipped = 0
        void scan(books, cache, remote, request.signal).finally(() => {
            if (stop === request) running = false
        })
    }

    async function scan(files: Item[], cache: Index, remote: boolean, signal: AbortSignal) {
        // A cold search has to authenticate the complete encrypted journal.
        // Bound transient memory and leave larger files for normal opening.
        const sizes = remote ? await library.syncedSizes(signal).catch(() => new Map<string, number>()) : undefined
        for (const item of files) {
            if (signal.aborted) return
            const id = item.document
            if (!remote && cache.has(id)) continue
            if (sizes && (sizes.get(id) ?? Infinity) > 64 * 1024 * 1024) {
                skipped++
                continue
            }
            try {
                const prior = cache.get(id)
                const data = await library.searchPages(id, remote ? 'online' : 'local', signal, prior?.partial ? undefined : prior?.tips)
                if (data && !signal.aborted) cache.set(id, indexPages(item.listingRevision, data))
            } catch { if (remote && !signal.aborted) skipped++ }
        }
    }

    function open(event: MouseEvent, item: Item, page?: string) {
        if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        event.preventDefault()
        if (!busy) visit(item, page)
    }
</script>

<div role="search" class="mb-4 flex flex-wrap items-center gap-3 text-sm">
    <input type="search" aria-label="Search library" placeholder="Search names, tags and typed text" bind:this={input}
        bind:value={search.query} onkeydown={e => { if (e.key === 'Escape' && !e.isComposing) close() }} />
    <select aria-label="Filter by type" bind:value={search.kind}>
        <option value="">All files</option>
        <option value="notebook">Notebooks</option>
        <option value="pdf">PDFs</option>
        <option value="epub">EPUBs</option>
        <option value="folder">Folders</option>
        <option value="pinned">Pinned</option>
    </select>
    <select aria-label="Filter by tag" bind:value={search.tag}>
        <option value="">All tags</option>
        {#each index.filters as [id, label] (id)}
            <option value={id}>{label}</option>
        {/each}
        {#if search.tag && !index.filters.some(([id]) => id === search.tag)}
            <option value={search.tag}>{search.tag}</option>
        {/if}
    </select>
    <button class="wf-link" onclick={close}>Close search</button>
</div>
{#if books.length}
    <div class="mb-3 flex flex-wrap gap-x-3 text-xs text-(--library-muted)">
        <span role="status">Tags and typed text · {complete} of {books.length} synced files indexed{running ? '…' : ''}</span>
        {#if running}
            <button class="wf-link" onclick={() => stop?.abort()}>Stop</button>
        {:else if online}
            <button class="wf-link" onclick={() => start(true)}>Search synced files</button>
        {/if}
        {#if skipped && !running}
            <span>Couldn’t refresh {skipped} {skipped === 1 ? 'file' : 'files'}. Open large files first.</span>
        {/if}
    </div>
{/if}
<ul aria-label="Search results" class="text-sm">
    {#each matches as { item, labels, pages } (item.document)}
        {@const path = folderPath(item.metadata.parent, cards).map(p => p.name).join(' / ')}
        {@const href = '/library#' + library.id + '/' + (item.kind === 'folder' ? 'folder/' : 'app/') + item.document}
        <li class="border-t border-(--gray-2) py-3 wrap-anywhere">
            <a class="wf-nav" {href} onclick={e => open(e, item)}>{item.metadata.visibleName}</a>
            <span class="text-xs text-(--library-muted)">{path || 'Library'}{item.availability ? ' · Tablet only' : ''}</span>
            {#each [...labels] as [id, label]}
                <button class="wf-link text-xs" onclick={() => search.tag = id}>#{label}</button>
            {/each}
            {#each pages as page (page.id)}
                <div class="mt-2 pl-4">
                    <a class="wf-link" aria-label={item.metadata.visibleName + ', page ' + page.number}
                        href={href + '/' + page.id} onclick={e => open(e, item, page.id)}>Page {page.number}{page.name ? ' · ' + page.name : ''}</a>
                    {#each [...page.labels] as [id, label]}
                        <button class="wf-link text-xs" onclick={() => search.tag = id}>#{label}</button>
                    {/each}
                </div>
            {/each}
        </li>
    {:else}
        <li>{running ? 'Searching…' : complete < books.length ? 'No matches in the files checked.' : 'No matches.'}</li>
    {/each}
</ul>

<style>
    input, select {
        max-width: 100%;
        min-width: 0;
        border: 1px solid var(--gray-3);
        border-radius: var(--radius);
        padding: 0.5rem;
        background: var(--gray-1);
    }
    input { flex: 1 1 20rem; }
    select { max-width: min(100%, 14rem); }
</style>
