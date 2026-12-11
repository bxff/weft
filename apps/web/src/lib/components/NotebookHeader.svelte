<script lang="ts">
    import { onDestroy, tick } from 'svelte'
    import { goto } from '$app/navigation'
    import { DropdownMenu, Popover } from 'bits-ui'
    import { ArrowLeft, Check, ChevronLeft, ChevronRight, Ellipsis, Pencil, Plus } from '@lucide/svelte'
    import type { DocumentInfo } from '@weft/sync-engine'
    import { libraryViewScope } from '$lib/auth'
    import { importSession } from '$lib/document-import'

    let { doc, pageId, backHref, refresh, blocked, menuTarget = $bindable() }: {
        doc: DocumentInfo | null
        pageId: string
        backHref: string
        refresh: () => Promise<void>
        blocked: boolean
        menuTarget: HTMLElement | undefined
    } = $props()

    let picker = $state(false)
    let editing = $state<{ page?: string; original: string } | null>(null)
    let value = $state('')
    let field = $state<HTMLInputElement>()
    let titleButton = $state<HTMLButtonElement>()
    let pageButton = $state<HTMLButtonElement | null>(null)
    let currentPageLink = $state<HTMLAnchorElement>()
    let pagesList = $state<HTMLElement>()
    let busy = $state(false)
    let error = $state('')
    let session: ReturnType<typeof importSession> | undefined
    let newPageId: string | undefined
    onDestroy(() => session?.abort())
    $effect(() => {
        if (blocked) session?.abort()
    })

    const current = $derived(doc?.pages.findIndex(item => item.id === pageId) ?? -1)
    const previous = $derived(doc && current > 0 ? doc.pages[current - 1] : undefined)
    const next = $derived(doc && current >= 0 ? doc.pages[current + 1] : undefined)
    const activePage = $derived(doc && current >= 0 ? label(doc.pages[current], current) : 'Page')

    function label(item: DocumentInfo['pages'][number], index: number) {
        return item.name || `Page ${index + 1}`
    }

    function notebookUrl(id: string, page: string) {
        return `/app/${encodeURIComponent(id)}/${encodeURIComponent(page)}`
    }

    async function startRename(original: string, page?: string) {
        if (!doc || busy) return
        error = ''
        value = original
        editing = { page, original }
        await tick()
        field?.focus()
        field?.select()
    }

    async function closeRename(restoreFocus: boolean) {
        const editedPage = editing?.page
        editing = null
        if (!restoreFocus) return
        await tick()
        if (editedPage) {
            const buttons = pagesList?.querySelectorAll<HTMLButtonElement>('[data-page-actions]')
            Array.from(buttons ?? []).find(button => button.dataset.pageActions === editedPage)?.focus()
        } else {
            titleButton?.focus()
        }
    }

    function navigatePicker(event: KeyboardEvent) {
        // Keep canvas shortcuts out of the picker while retaining its own keys.
        if (event.key !== 'Escape') event.stopPropagation()
        if (!pagesList || !(event.target instanceof HTMLAnchorElement) ||
            !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
        const links = Array.from(pagesList.querySelectorAll('a'))
        const index = links.indexOf(event.target)
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? links.length - 1 :
            (index + (event.key === 'ArrowDown' ? 1 : -1) + links.length) % links.length
        event.preventDefault()
        links[next]?.focus()
    }

    async function request(path: string, method: string, data: object) {
        const scope = libraryViewScope()
        if (!scope || blocked) throw Error('Sign in to make changes.')
        const active = session = importSession(scope)
        try {
            const response = await active.request(path, {
                method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
            })
            const result = await response.json()
            if (!active.current()) throw Error('The selected account changed.')
            return result
        } finally {
            active.abort()
            if (session === active) session = undefined
        }
    }

    async function saveRename(restoreFocus: boolean) {
        if (!editing || !doc || busy) return
        const target = editing
        const name = value.trim()
        if (!name || name === target.original) {
            await closeRename(restoreFocus)
            return
        }
        busy = true
        error = ''
        const path = `/api/documents/${encodeURIComponent(doc.id)}`
        try {
            await request(target.page ? `${path}/pages/${encodeURIComponent(target.page)}/name` : path, 'PATCH', { name })
            await refresh()
            await closeRename(restoreFocus)
        } catch (cause) {
            error = cause instanceof Error ? cause.message : 'Could not save the name.'
        } finally {
            busy = false
        }
    }

    async function createPage() {
        if (doc?.type !== 'notebook' || busy) return
        const { id } = doc
        const fromPage = pageId
        busy = true
        picker = false
        error = ''
        try {
            newPageId ??= crypto.randomUUID()
            const { pageId: targetPage } = await request(`/api/documents/${encodeURIComponent(id)}/pages`, 'POST', { id: newPageId })
            newPageId = undefined
            await refresh()
            if (!blocked && doc?.id === id && pageId === fromPage) await goto(notebookUrl(id, targetPage))
        } catch (cause) {
            error = cause instanceof Error ? cause.message : 'Could not create the page.'
        } finally {
            busy = false
        }
    }
</script>

{#snippet pageArrow(direction: 'previous' | 'next', href: string | undefined)}
    {@const Icon = direction === 'previous' ? ChevronLeft : ChevronRight}
    {@const name = direction === 'previous' ? 'Previous page' : 'Next page'}
    {#if href}
        <a {href} class="wf-editor-icon wf-page-arrow" aria-label={name} title={name}>
            <Icon size={16} aria-hidden="true" />
        </a>
    {:else}
        <span class="wf-editor-icon wf-page-arrow" aria-hidden="true">
            <Icon size={16} />
        </span>
    {/if}
{/snippet}

{#snippet renameField(name: string)}
    <input
        bind:this={field}
        bind:value
        class="wf-header-input"
        aria-label={name}
        size={Math.max(8, Math.min(value.length + 1, 24))}
        maxlength="256"
        readonly={busy}
        onblur={() => void saveRename(false)}
        onkeydown={(event) => {
            if (event.isComposing) return
            if (event.key === 'Enter') {
                event.preventDefault()
                void saveRename(true)
            } else if (event.key === 'Escape' && !busy) {
                event.preventDefault()
                error = ''
                void closeRename(true)
            }
        }}
    />
{/snippet}

<header class="wf-notebook-header" inert={blocked} aria-label="Notebook">
    <a href={backHref} class="wf-editor-icon" aria-label="Back to Library" data-tooltip="Back to Library">
        <ArrowLeft size={18} />
    </a>
    {#if doc}
        <div class="wf-notebook-path">
            {#if editing && !editing.page}
                {@render renameField('Notebook title')}
            {:else}
                <button type="button" bind:this={titleButton} class="wf-path-button wf-notebook-title"
                    title="Rename notebook" onclick={() => void startRename(doc.name)}>{doc.name}</button>
            {/if}
            {#if current >= 0}
                <span class="wf-path-divider" aria-hidden="true">/</span>
                <div class="wf-page-navigation" role="group" aria-label="Page navigation">
                    {#if doc.pages.length > 1}
                        {@render pageArrow('previous', previous && notebookUrl(doc.id, previous.id))}
                    {/if}
                    <Popover.Root bind:open={picker}>
                        <Popover.Trigger bind:ref={pageButton} class="wf-path-button wf-page-trigger" title="Switch or manage pages">
                            <span>{activePage}</span>
                        </Popover.Trigger>
                        <Popover.Content class="wf-page-picker" align="start" sideOffset={4} aria-label="Notebook pages"
                            onkeydown={navigatePicker}
                            onOpenAutoFocus={(event) => {
                                event.preventDefault()
                                currentPageLink?.focus()
                            }}
                            onCloseAutoFocus={() => { if (editing?.page) editing = null }}>
                            <nav bind:this={pagesList} aria-label="Pages" class="wf-page-list">
                                {#each doc.pages as item, index (item.id)}
                                    <div class="wf-page-entry" class:current={item.id === pageId}>
                                        {#if editing?.page === item.id}
                                            {@render renameField('Page name')}
                                        {:else if item.id === pageId}
                                            <a bind:this={currentPageLink} class="wf-page-row" aria-current="page"
                                                href={notebookUrl(doc.id, item.id)} onclick={() => (picker = false)}>
                                                <Check size={15} /> <span>{label(item, index)}</span>
                                            </a>
                                        {:else}
                                            <a class="wf-page-row" href={notebookUrl(doc.id, item.id)} onclick={() => (picker = false)}>
                                                <span class="wf-page-row-spacer"></span><span>{label(item, index)}</span>
                                            </a>
                                        {/if}
                                        <DropdownMenu.Root>
                                            <DropdownMenu.Trigger class="wf-editor-icon wf-page-ellipsis"
                                                aria-label={`Actions for ${label(item, index)}`} data-page-actions={item.id}>
                                                <Ellipsis size={16} />
                                            </DropdownMenu.Trigger>
                                            <DropdownMenu.Content class="wf-page-submenu" side="right" align="start"
                                                onCloseAutoFocus={(event) => { if (editing?.page) event.preventDefault() }}>
                                                <DropdownMenu.Item class="wf-page-row" disabled={busy}
                                                    onSelect={() => void startRename(label(item, index), item.id)}>
                                                    <Pencil size={15} /> Rename page
                                                </DropdownMenu.Item>
                                            </DropdownMenu.Content>
                                        </DropdownMenu.Root>
                                    </div>
                                {/each}
                            </nav>
                            {#if doc.type === 'notebook'}
                                <div class="wf-page-actions">
                                    <button type="button" class="wf-page-row" disabled={busy} onclick={() => void createPage()}>
                                        Create new page <Plus size={16} />
                                    </button>
                                </div>
                            {/if}
                        </Popover.Content>
                    </Popover.Root>
                    {#if doc.pages.length > 1}
                        {@render pageArrow('next', next && notebookUrl(doc.id, next.id))}
                    {/if}
                </div>
            {/if}
        </div>
    {/if}
    <div class="wf-header-menu" bind:this={menuTarget}></div>
    {#if error}<p class="wf-header-error" role="alert">{error}</p>{/if}
</header>
