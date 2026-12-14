<script lang="ts">
    import { tick } from 'svelte'
    import { DropdownMenu, Popover } from 'bits-ui'
    import { Check, ChevronLeft, ChevronRight, Ellipsis, Pencil, Plus } from '@lucide/svelte'

    let { pages, names, index, title, busy, notebook, jump, rename }: {
        pages: string[]
        names: Record<string, string>
        index: number
        title: string
        busy: boolean
        notebook: boolean
        jump: (to: number | 'add' | 'remove') => void
        rename?: (page: string, name: string, original: string | undefined) => void
    } = $props()

    const label = (i: number) => names[pages[i]!] || `Page ${i + 1}`
    let picker = $state(false)
    // Popover placement can mount its focus scope twice during a key press.
    let cursor = 0
    let list = $state<HTMLElement>()
    let editing = $state<{ page: string; original: string | undefined }>()
    let field = $state<HTMLInputElement>()
    let value = $state('')

    export function picking() { return picker }

    function go(to: number | 'add' | 'remove') {
        picker = false
        if (!busy && to !== index) jump(to)
    }

    async function edit(page: string, i: number) {
        editing = { page, original: names[page] }
        value = label(i)
        await tick()
        field?.focus()
        field?.select()
    }

    async function finish(save: boolean) {
        if (!editing) return
        const { page, original } = editing
        editing = undefined
        const name = value.trim()
        if (save && name && name !== original && name !== label(pages.indexOf(page))) {
            picker = false
            rename?.(page, name, original)
        } else {
            await tick()
            list?.querySelector<HTMLButtonElement>(`[data-page-actions="${page}"]`)?.focus()
        }
    }

    function navigate(event: KeyboardEvent) {
        if (event.key !== 'Escape') event.stopPropagation()
        if (!list || !(event.target instanceof HTMLButtonElement) || !event.target.hasAttribute('data-page') ||
            !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
        const rows = Array.from(list.querySelectorAll<HTMLButtonElement>('[data-page]'))
        cursor = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 :
            (rows.indexOf(event.target) + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length
        event.preventDefault()
        rows[cursor]?.focus()
    }
</script>

{#snippet arrow(previous: boolean)}
    {@const Icon = previous ? ChevronLeft : ChevronRight}
    {@const name = previous ? 'Previous page' : 'Next page'}
    {@const to = index + (previous ? -1 : 1)}
    {#if pages.length > 1}
        <button class="wf-editor-icon wf-page-arrow max-sm:min-w-7! max-sm:w-7!" aria-label={name} title={name} disabled={busy || !pages[to]}
            onclick={() => go(to)}><Icon size={16} /></button>
    {/if}
{/snippet}

<div class="wf-notebook-path">
    <span class="wf-notebook-title truncate max-sm:hidden" title={title}>{title}</span>
    <span class="wf-path-divider max-sm:hidden" aria-hidden="true">/</span>
    <div class="wf-page-navigation sm:shrink-0!" role="group" aria-label="Page navigation">
        {@render arrow(true)}
        <Popover.Root bind:open={picker} onOpenChange={() => cursor = index}>
            <Popover.Trigger class="wf-path-button wf-page-trigger max-sm:min-w-0! max-sm:px-1!" title="Switch or manage pages" disabled={busy}>
                {label(index)}
            </Popover.Trigger>
            <Popover.Content class="wf-page-picker" align="start" sideOffset={4} aria-label="Notebook pages"
                onkeydown={navigate} onOpenAutoFocus={event => {
                    event.preventDefault()
                    list?.querySelectorAll<HTMLButtonElement>('[data-page]')[cursor]?.focus()
                }}>
                <nav bind:this={list} aria-label="Pages" class="wf-page-list">
                    {#each pages as page, i (page)}
                        <div class="wf-page-entry" class:current={i === index}>
                            {#if editing?.page === page}
                                <input bind:this={field} bind:value class="wf-header-input" aria-label="Page name"
                                    maxlength="256" onblur={() => void finish(true)} onkeydown={event => {
                                        if (!event.isComposing && (event.key === 'Enter' || event.key === 'Escape')) {
                                            event.preventDefault()
                                            event.stopPropagation()
                                            void finish(event.key === 'Enter')
                                        }
                                    }} />
                            {:else}
                                <button class="wf-page-row" data-page aria-current={i === index ? 'page' : undefined} onclick={() => go(i)}>
                                    {#if i === index}<Check size={15} />{:else}<span class="wf-page-row-spacer"></span>{/if}
                                    <span>{label(i)}</span>
                                </button>
                            {/if}
                            {#if rename}
                                <DropdownMenu.Root>
                                    <DropdownMenu.Trigger class="wf-editor-icon wf-page-ellipsis"
                                        aria-label={`Actions for ${label(i)}`} data-page-actions={page}>
                                        <Ellipsis size={16} />
                                    </DropdownMenu.Trigger>
                                    <DropdownMenu.Content class="wf-page-submenu" side="right" align="start"
                                        onCloseAutoFocus={event => { if (editing) event.preventDefault() }}>
                                        <DropdownMenu.Item class="wf-page-row" onSelect={() => void edit(page, i)}>
                                            <Pencil size={15} /> Rename page
                                        </DropdownMenu.Item>
                                    </DropdownMenu.Content>
                                </DropdownMenu.Root>
                            {/if}
                        </div>
                    {/each}
                </nav>
                {#if notebook}
                    <div class="wf-page-actions">
                        <button class="wf-page-row" onclick={() => go('add')}>Create new page <Plus size={16} /></button>
                        <button class="wf-page-row" disabled={pages.length === 1} onclick={() => go('remove')}>Remove page…</button>
                    </div>
                {/if}
            </Popover.Content>
        </Popover.Root>
        {@render arrow(false)}
    </div>
</div>
