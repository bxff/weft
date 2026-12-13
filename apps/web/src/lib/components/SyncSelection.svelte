<script lang="ts">
    import { ChevronLeft, ChevronRight } from '@lucide/svelte'
    import type { Library } from '../../../../../device/revisions/client'

    type Item = ReturnType<Library['list']>[number]
    let { items, usage, disabled, set }: {
        items: Item[]
        usage: { bytes: number; limit: number } | undefined
        disabled: boolean
        set: (id: string, enabled: boolean) => void
    } = $props()

    let parent = $state('')
    const folder = $derived(items.find(item => item.document === parent))
    const visible = $derived(items.filter(item => item.metadata.parent === (folder?.document ?? ''))
        .sort((a, b) => Number(b.kind === 'folder') - Number(a.kind === 'folder') ||
            a.metadata.visibleName.localeCompare(b.metadata.visibleName)))

    function size(n: number) {
        const scale = n >= 2 ** 30 ? 3 : n >= 2 ** 20 ? 2 : n >= 1024 ? 1 : 0
        return (n / 1024 ** scale).toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' ' + ['bytes', 'KiB', 'MiB', 'GiB'][scale]
    }
</script>

{#if usage}
    <p class="my-3 font-medium">{size(usage.bytes)}{usage.limit ? ' of ' + size(usage.limit) : ''} used</p>
{/if}
<p>Uncheck a file or folder to pause sync. Copies already in Weft stay saved.</p>
{#if items.length}
    <div class="py-3 font-medium">
        {#if folder}
            <button class="flex items-center gap-1" onclick={() => parent = folder!.metadata.parent} aria-label="Back to parent folder">
                <ChevronLeft size={16} /><span class="wrap-anywhere">{folder.metadata.visibleName}</span>
            </button>
        {:else}
            My files
        {/if}
    </div>
    <div class="max-h-[36dvh] overflow-auto border-y border-(--library-edge)">
        {#each visible as item (item.document)}
            {@const name = item.metadata.visibleName}
            {@const inherited = !!folder?.excluded}
            <div class="flex min-h-10 items-center gap-3 py-1">
                <input type="checkbox" checked={!item.excluded} aria-label={'Sync ' + name}
                    disabled={disabled || inherited} class="size-4 shrink-0 accent-(--blue)"
                    onclick={event => { event.preventDefault(); set(item.document, !!item.excluded) }} />
                {#if item.kind === 'folder'}
                    <button class="flex flex-1 items-center justify-between gap-1 py-1 text-left" onclick={() => parent = item.document}>
                        <span class="wrap-anywhere">{name}</span><ChevronRight size={16} />
                    </button>
                {:else}
                    <span class="flex-1 wrap-anywhere">{name}</span>
                {/if}
                {#if item.excluded || item.availability}
                    <span class="text-xs text-(--library-muted)">{item.excluded === 'item' ? 'Paused' : inherited ? 'Folder paused'
                        : item.availability === 'tablet' ? 'On tablet' : item.availability === 'returning' ? 'Syncing' : 'Requested'}</span>
                {/if}
            </div>
        {:else}
            <p class="py-2 text-(--library-muted)">Empty folder</p>
        {/each}
    </div>
{/if}
