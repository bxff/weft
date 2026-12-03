<script lang="ts">
    import type { DocumentInfo } from '@weft/sync-engine'
    import { indexLibrary, notebookHref, searchLibrary, tagKey } from '$lib/library-search'

    let { documents, query = $bindable(), selectedTag = $bindable(), openFolder }: {
        documents: DocumentInfo[]
        query: string
        selectedTag: string
        openFolder: (id: string) => void
    } = $props()

    const index = $derived(indexLibrary(documents))
    const searching = $derived(Boolean(query.trim() || selectedTag))
    const matches = $derived(searching ? searchLibrary(index, query, selectedTag) : [])

    function clear() {
        query = ''
        selectedTag = ''
    }

    function filter(tag: string) {
        query = ''
        selectedTag = tagKey(tag)
    }
</script>

{#snippet tagLinks(labels: string[])}
    <span class="flex flex-wrap gap-x-2 gap-y-1 text-xs">
        {#each labels as label (label)}
            <button type="button" class="wf-nav break-all" aria-label={`Filter by tag ${label}`}
                onclick={() => filter(label)}>#{label}</button>
        {/each}
    </span>
{/snippet}

<div role="search" aria-label="Library" class="flex flex-wrap items-center gap-3 border-b py-4 text-sm" style="border-color: var(--gray-2)">
    <input type="search" aria-label="Search library" placeholder="Search notebooks and tags"
        bind:value={query}
        onkeydown={event => {
            if (event.key === 'Escape' && searching) {
                event.preventDefault()
                clear()
            }
        }}
        class="w-full min-w-0 border px-3 py-2 outline-none focus:border-[var(--blue)] sm:max-w-md sm:flex-1"
        style="border-color: var(--gray-3); border-radius: var(--radius); background: var(--gray-1); color: var(--gray-f)" />
    {#if index.tags.length || selectedTag}
        <select aria-label="Filter by tag" bind:value={selectedTag} class="max-w-full border px-2 py-2 outline-none focus:border-[var(--blue)] sm:max-w-[14rem]"
            style="border-color: var(--gray-3); border-radius: var(--radius); background: var(--gray-1); color: var(--gray-b)">
            <option value="">All tags</option>
            {#each index.tags as [key, label] (key)}
                <option value={key}>{label}</option>
            {/each}
            {#if selectedTag && !index.tags.some(([key]) => key === selectedTag)}
                <option value={selectedTag}>{selectedTag}</option>
            {/if}
        </select>
    {/if}
    {#if searching}
        <button type="button" class="wf-nav" onclick={clear}>Clear search</button>
    {/if}
</div>

{#if searching}
    <p role="status" class="py-4 text-sm text-gray-7">
        {matches.length ? `${matches.length} ${matches.length === 1 ? 'match' : 'matches'} in your library` : 'No matches in your library.'}
    </p>
    {#if matches.length}
        <ul aria-label="Search results" class="divide-y divide-[var(--gray-2)] border-y border-[var(--gray-2)]">
            {#each matches as { doc, parents, documentMatch, documentTags, pages } (doc.id)}
                {@const href = documentMatch && doc.type !== 'folder' ? notebookHref(doc) : undefined}
                <li class="space-y-2 py-4">
                    <div class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                        {#if documentMatch && doc.type === 'folder'}
                            <button type="button" class="wf-link min-w-0 max-w-full break-words text-left" onclick={() => {
                                clear()
                                openFolder(doc.id)
                            }}>
                                {doc.name}
                            </button>
                        {:else if href}
                            <a {href} class="wf-link min-w-0 max-w-full break-words">{doc.name}</a>
                        {:else}
                            <span class="min-w-0 max-w-full break-words" style="color: var(--gray-f)">{doc.name}</span>
                        {/if}
                        <span class="min-w-0 max-w-full break-words text-xs text-gray-7">{parents.length ? parents.join(' / ') : 'Library'}</span>
                    </div>
                    {#if documentMatch}
                        {#if documentTags.length}{@render tagLinks(documentTags)}{/if}
                        {#if !href && doc.type !== 'folder'}<p class="text-xs text-gray-7">No pages synced yet.</p>{/if}
                    {/if}
                    {#if pages.length}
                        <ul aria-label={`Tagged pages in ${doc.name}`} class="space-y-2 border-l border-[var(--gray-3)] pl-3">
                            {#each pages as matchedPage (matchedPage.id)}
                                <li class="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
                                    <a href={matchedPage.href} aria-label={`${doc.name}, page ${matchedPage.number}`}
                                        class="wf-link">Page {matchedPage.number}</a>
                                    {@render tagLinks(matchedPage.labels)}
                                </li>
                            {/each}
                        </ul>
                    {/if}
                </li>
            {/each}
        </ul>
    {/if}
{/if}
