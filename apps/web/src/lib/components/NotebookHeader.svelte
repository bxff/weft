<script lang="ts">
    import { tick, type Snippet } from 'svelte'
    import { DropdownMenu, Popover } from 'bits-ui'
    import { Check, ChevronLeft, ChevronRight, Ellipsis, Pencil, Plus } from '@lucide/svelte'

    let { pages, names, index, title, busy, notebook, jump, rename, renameTitle, pageBase }: {
        pages: string[]
        names: Record<string, string>
        index: number
        title: string
        busy: boolean
        notebook: boolean
        pageBase?: string | undefined
        renameTitle?: ((name: string, keyboard: boolean) => void) | undefined
        jump: (to: number | 'add' | 'remove') => void
        rename?: (page: string, name: string, original: string | undefined) => void
    } = $props()

    const label = (i: number) => names[pages[i]!] || `Page ${i + 1}`
    let picker = $state(false)
    // Popover placement can mount its focus scope twice during a key press.
    let cursor = 0
    let list = $state<HTMLElement>()
    let titleButton = $state<HTMLButtonElement>()
    type Edit = { page?: string; initial: string; submit: (name: string, keyboard: boolean) => void }
    let editing = $state.raw<Edit>()
    let field = $state<HTMLInputElement>()
    let value = $state('')

    export function focusTitle() { titleButton?.focus({ preventScroll: true }) }
    export function titleFocused() { return document.activeElement === titleButton }
    export function picking() { return picker || !!editing }

    function go(to: number | 'add' | 'remove') {
        picker = false
        if (!busy && to !== index) jump(to)
    }

    async function edit(target: Edit) {
        editing = target
        value = target.initial
        await tick()
        field?.focus()
        field?.select()
    }

    function editPage(page: string, i: number) {
        const original = names[page]
        void edit({ page, initial: label(i), submit: name => rename?.(page, name, original) })
    }

    async function finish(save: boolean, keyboard = false) {
        if (!editing) return
        const { page, initial, submit } = editing
        editing = undefined
        const name = value.trim()
        if (save && name && name !== initial && (page || renameTitle)) {
            picker = false
            submit(name, keyboard)
        } else {
            await tick()
            if (page) list?.querySelector<HTMLButtonElement>(`[data-page-actions="${page}"]`)?.focus()
            else titleButton?.focus()
        }
    }

    function navigate(event: KeyboardEvent) {
        if (event.key !== 'Escape') event.stopPropagation()
        if (!list || !(event.target instanceof HTMLElement) || !event.target.hasAttribute('data-page') ||
            !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
        const rows = Array.from(list.querySelectorAll<HTMLElement>('[data-page]'))
        cursor = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 :
            (rows.indexOf(event.target) + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length
        event.preventDefault()
        rows[cursor]?.focus()
    }
</script>

{#snippet renameField(name: string)}
    <input bind:this={field} bind:value class="wf-header-input" aria-label={name}
        size={Math.max(8, Math.min(value.length + 1, 24))}
        maxlength="256" readonly={busy} onblur={() => void finish(true)} onkeydown={event => {
            event.stopPropagation()
            if (!event.isComposing && (event.key === 'Enter' || event.key === 'Escape')) {
                event.preventDefault()
                void finish(event.key === 'Enter', true)
            }
        }} />
{/snippet}

{#snippet pageControl(i: number, classes: string, name: string | undefined, children: Snippet)}
    {@const current = !name && i === index ? 'page' : undefined}
    {#if pageBase && pages[i]}
        <a href={pageBase + pages[i]} class={classes} title={name} aria-label={name} aria-current={current}
            data-page={name ? undefined : ''} inert={busy} onclick={event => {
                if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
                event.preventDefault()
                go(i)
            }}>{@render children()}</a>
    {:else}
        <button class={classes} title={name} aria-label={name} aria-current={current}
            data-page={name ? undefined : ''} disabled={busy || !pages[i]} onclick={() => go(i)}>{@render children()}</button>
    {/if}
{/snippet}

{#snippet arrow(previous: boolean)}
    {@const Icon = previous ? ChevronLeft : ChevronRight}
    {@const name = previous ? 'Previous page' : 'Next page'}
    {@const to = index + (previous ? -1 : 1)}
    {#if pages.length > 1}
        {#snippet icon()}<Icon size={16} />{/snippet}
        {@render pageControl(to, 'wf-editor-icon wf-page-arrow max-sm:min-w-7! max-sm:w-7! max-[22.5rem]:min-w-6! max-[22.5rem]:w-6!', name, icon)}
    {/if}
{/snippet}

<div class="wf-notebook-path">
    {#if editing && editing.page === undefined}
        {@render renameField('Notebook title')}
    {:else if renameTitle}
        <button bind:this={titleButton} class="wf-path-button wf-notebook-title max-sm:hidden" title="Rename notebook"
            aria-label={'Rename notebook ' + title}
            disabled={busy} onclick={() => renameTitle && edit({ initial: title, submit: renameTitle })}>{title}</button>
    {:else}
        <span class="wf-notebook-title truncate max-sm:hidden" title={title}>{title}</span>
    {/if}
    <span class="wf-path-divider max-sm:hidden" aria-hidden="true">/</span>
    <div class="wf-page-navigation sm:shrink-0!" role="group" aria-label="Page navigation">
        {@render arrow(true)}
        <Popover.Root bind:open={picker} onOpenChange={() => cursor = index}>
            <Popover.Trigger class="wf-path-button wf-page-trigger max-sm:min-w-6! max-sm:px-1!" title="Switch or manage pages"
                aria-label={label(index)} disabled={busy}>
                {#if pages.length > 1}
                    <span class="max-[360px]:hidden">{label(index)}</span><span class="min-[360px]:hidden">{index + 1}</span>
                {:else}
                    {label(index)}
                {/if}
            </Popover.Trigger>
            <Popover.Content class="wf-page-picker" align="start" sideOffset={4} aria-label="Notebook pages"
                onkeydown={navigate} onOpenAutoFocus={event => {
                    event.preventDefault()
                    list?.querySelectorAll<HTMLElement>('[data-page]')[cursor]?.focus()
                }}>
                <nav bind:this={list} aria-label="Pages" class="wf-page-list">
                    {#each pages as page, i (page)}
                        <div class="wf-page-entry" class:current={i === index}>
                            {#if editing?.page === page}
                                {@render renameField('Page name')}
                            {:else}
                                {#snippet row()}
                                    {#if i === index}<Check size={15} />{:else}<span class="wf-page-row-spacer"></span>{/if}
                                    <span>{label(i)}</span>
                                {/snippet}
                                {@render pageControl(i, 'wf-page-row', undefined, row)}
                            {/if}
                            {#if rename}
                                <DropdownMenu.Root>
                                    <DropdownMenu.Trigger class="wf-editor-icon wf-page-ellipsis"
                                        aria-label={`Actions for ${label(i)}`} data-page-actions={page}>
                                        <Ellipsis size={16} />
                                    </DropdownMenu.Trigger>
                                    <DropdownMenu.Content class="wf-page-submenu" side="right" align="start"
                                        onCloseAutoFocus={event => { if (editing) event.preventDefault() }}>
                                        <DropdownMenu.Item class="wf-page-row" onSelect={() => editPage(page, i)}>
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
