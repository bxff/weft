<script lang="ts">
    import { Check, CloudOff, FileText, FolderClosed, FolderInput, Notebook, Pin } from '@lucide/svelte'
    import { onDestroy, tick, type Snippet } from 'svelte'
    import { previews } from '$lib/covers.svelte'
    import type { Library } from '../../../../../device/revisions/client'
    import LibraryDialog, { type Card } from './LibraryDialog.svelte'

    type Item = ReturnType<Library['list']>[number]
    let { library, online, revision, opening, folders, notebooks, docs, busy, filing, readOnly, fileTarget, caption, syncLabel, visit, menu, move,
        error = $bindable('') }: {
        library: Library
        online: boolean
        revision: number
        opening: boolean
        folders: Item[]
        notebooks: Item[]
        docs: Card[]
        busy: boolean
        filing: boolean
        readOnly: boolean
        fileTarget: string
        caption: (item: Item) => string
        syncLabel: (item: Item) => string
        visit: (item: Item) => void
        menu: Snippet<[Item, () => void]>
        move: (items: Item[], parent: string) => Promise<true | void>
        error: string
    } = $props()

    // Entering and leaving a move must not wake every individual card.
    const interrupt = $derived(opening || busy && !filing)
    const cover = previews(() => library, () => online, () => revision, () => interrupt, () => {
        if (readOnly) return []
        const shown = new Set(notebooks.map(item => item.document))
        return library.list(true).filter(item => item.kind !== 'folder' && !item.availability && !shown.has(item.document))
    }, () => filing || !!moving || !!dragged)
    let selected = $state.raw<string[]>([])
    let moving = $state.raw<Item[]>()
    let dragged = $state.raw<Item>()
    let target = $state('')
    let trigger = ''
    let done = $state<HTMLButtonElement>()
    let moveButton = $state<HTMLButtonElement>()
    const items = $derived([...folders, ...notebooks.filter(item => !item.availability)])
    const checked = $derived(new Set(selected))
    const selection = $derived(items.filter(item => checked.has(item.document)))
    const all = $derived(selection.length === items.length)

    export function selecting() { return !!selected.length || !!moving }
    export function inDialog() { return !!moving }

    // The tablet can move a selected item out of view. Don't reselect it if it comes back.
    $effect.pre(() => {
        if (busy) return
        if (readOnly && moving) {
            moving = undefined
            error = 'Reconnect to move these items.'
        }
        if (!selected.length) return
        if (readOnly || !selection.length) {
            const focus = document.activeElement
            selected = []
            if (focus?.closest('.bulk-toolbar, .wf-library-card-link, .bulk-folder')) void restoreFocus(focus)
        } else if (selected.length !== selection.length) selected = selection.map(i => i.document)
    })

    async function restoreFocus(focus: Element) {
        await tick()
        if (focus.isConnected || document.activeElement !== document.body || selecting()) return
        for (const item of document.querySelectorAll<HTMLElement>('.bulk-folder, .wf-library-card-link')) {
            const { bottom } = (item.closest('.wf-library-card') ?? item).getBoundingClientRect()
            if (item.getBoundingClientRect().bottom > 0 && bottom <= innerHeight)
                return item.focus({ preventScroll: true })
        }
        document.getElementById('library-sort-trigger')?.focus({ preventScroll: true })
    }

    async function start(item: Item) {
        if (busy || readOnly || selecting() || !items.some(i => i.document === item.document)) return
        trigger = (item.kind === 'folder' ? 'library-folder-' : 'library-card-actions-') + item.document
        selected = [item.document]
        await tick()
        done?.focus({ preventScroll: true })
    }

    async function finish() {
        selected = []
        await tick()
        const button = document.getElementById(trigger) ?? document.getElementById('library-sort-trigger')
        button?.focus({ preventScroll: true })
    }

    function toggle(id: string) {
        if (checked.has(id) && selected.length === 1) return void finish()
        selected = checked.has(id) ? selected.filter(value => value !== id) : [...selected, id]
    }

    let hold: ReturnType<typeof setTimeout>
    let pressed: PointerEvent | undefined
    let consumed = ''
    function cancel() {
        clearTimeout(hold)
        pressed = undefined
    }
    onDestroy(cancel)
    function press(event: PointerEvent, item: Item) {
        cancel()
        consumed = ''
        if (event.pointerType !== 'touch' || selecting() || readOnly) return
        pressed = event
        hold = setTimeout(() => {
            consumed = item.document
            void start(item)
        }, 500)
    }

    function drag(event: DragEvent, item: Item) {
        if (!event.dataTransfer || readOnly || busy || selecting() || item.availability) return event.preventDefault()
        dragged = item
        event.dataTransfer.effectAllowed = 'move'
        event.dataTransfer.setData('application/x-weft-move', 'move')
    }

    function drop(event: DragEvent, folder: Item) {
        if (!dragged || readOnly || busy || dragged.document === folder.document) return
        event.preventDefault()
        if (event.type === 'dragover') target = folder.document
        else {
            void move([dragged], folder.document)
            dragged = undefined
            target = ''
        }
    }

    async function confirm(parent: string) {
        if (!moving || busy) return
        if (readOnly) {
            error = 'Reconnect to move these items.'
            return
        }
        if (await move(moving, parent)) {
            moving = undefined
            await finish()
        }
    }
</script>

<svelte:window onkeydown={e => {
    if (e.key === 'Escape' && selected.length && !moving && !busy && !document.querySelector('dialog[open]')) void finish()
}} />

{#if selection.length}
    <div class="bulk-toolbar" role="group" aria-label="Selection tools">
        <span role="status">{selection.length} selected</span>
        <button class="bulk-action" disabled={busy}
            onclick={() => all ? finish() : selected = items.map(i => i.document)}>
            {all ? 'Deselect all' : 'Select all'}
        </button>
        <button class="bulk-action bulk-primary" bind:this={moveButton} disabled={busy}
            onclick={() => { error = ''; moving = selection }}>
            <FolderInput size={16} aria-hidden="true" /> Move
        </button>
        <button class="bulk-action" bind:this={done} disabled={busy} onclick={finish}>Done</button>
    </div>
{/if}

{#if moving}
    <LibraryDialog action={{ kind: 'bulk-move', ids: moving.map(i => i.document), source: moving[0]!.metadata.parent }}
        {docs} {busy} {error} move={confirm} close={() => {
            moving = undefined
            error = ''
            void tick().then(() => moveButton?.focus({ preventScroll: true }))
        }} />
{/if}

{#snippet check(id: string)}
    <span class="bulk-check" data-checked={checked.has(id)} aria-hidden="true">
        {#if checked.has(id)}<Check size={14} strokeWidth={2.5} />{/if}
    </span>
{/snippet}

<span hidden id="library-pinned">Pinned</span>
{#if folders.length}
    <div class="wf-library-grid wf-library-folders">
        {#each folders as item (item.document)}
            {@const id = item.document}
            <div class="bulk-folder-wrap">
                <button class="wf-library-folder bulk-folder" id={'library-folder-' + id}
                    title={item.metadata.visibleName} aria-describedby={item.metadata.pinned ? 'library-pinned' : undefined}
                    disabled={busy} aria-pressed={selecting() ? checked.has(id) : undefined}
                    data-bulk-selected={checked.has(id)} data-drop-target={target === id}
                    draggable={!readOnly && !selecting()}
                    ondragstart={e => drag(e, item)} ondragend={() => { dragged = undefined; target = '' }}
                    ondragover={e => drop(e, item)} ondrop={e => drop(e, item)}
                    ondragleave={() => target = ''}
                    onpointerdown={e => press(e, item)} onpointerup={cancel} onpointercancel={cancel}
                    onpointermove={e => {
                        if (pressed && Math.hypot(e.clientX - pressed.clientX, e.clientY - pressed.clientY) > 10) cancel()
                    }}
                    onclick={() => {
                        if (consumed === id) consumed = ''
                        else if (selecting()) toggle(id)
                        else visit(item)
                    }}>
                    <FolderClosed size={20} class="shrink-0" aria-hidden="true" />
                    <span class="wf-library-folder-name">{item.metadata.visibleName}</span>
                    {#if item.metadata.pinned}<Pin size={14} class="shrink-0" aria-hidden="true" />{/if}
                    {#if selecting()}{@render check(id)}{/if}
                </button>
                {#if item.trashed && item.restoreRevision}
                    <div class="absolute right-2 self-center">{@render menu(item, () => {})}</div>
                {:else if !selecting() && !readOnly}
                    <button class="bulk-folder-entry" aria-label={'Select ' + item.metadata.visibleName}
                        disabled={busy} onclick={() => start(item)}>{@render check(id)}</button>
                    <div class="absolute right-0 self-center">{@render menu(item, () => void start(item))}</div>
                {/if}
            </div>
        {/each}
    </div>
{/if}

<div class="wf-library-grid">
    {#each notebooks as item (item.document)}
        {@const id = item.document}
        <div class="wf-library-card" data-pdf={item.kind === 'pdf' ? id : undefined}
            data-bulk-selected={checked.has(id)} data-drop-target={fileTarget === id}>
            {#snippet card()}
                <span class="wf-library-cover relative block aspect-[3/4] overflow-hidden">
                    <span class="wf-library-cover-placeholder" aria-hidden="true">
                        {#if item.availability}<CloudOff size={28} strokeWidth={1.5} />
                        {:else if item.kind === 'notebook'}<Notebook size={28} strokeWidth={1.5} />
                        {:else}<FileText size={28} strokeWidth={1.5} />{/if}
                    </span>
                    {#if !item.availability}
                        {#key item.listingRevision}
                            <img use:cover data-document={id} hidden alt="" draggable="false"
                                class="absolute inset-0 h-full w-full bg-gray-1 object-contain object-top" />
                        {/key}
                    {/if}
                    {#if selecting() && !item.availability}{@render check(id)}{/if}
                </span>
                <span class="wf-library-card-title" title={item.metadata.visibleName}>{item.metadata.visibleName}</span>
                {#if item.availability}<span class="sr-only">{syncLabel(item)}</span>{/if}
            {/snippet}
            {#if item.availability}
                <button class="wf-library-card-link block w-full text-left cursor-pointer" disabled={busy || selecting()}
                    aria-describedby={item.metadata.pinned ? 'library-pinned' : undefined}
                    onclick={() => visit(item)}>
                    {@render card()}
                </button>
            {:else}
                <!-- Keep the image, observer and blob URL through selection changes. -->
                <a class="wf-library-card-link block w-full text-left cursor-pointer"
                    href={selecting() ? undefined : '/library#' + library.id + '/app/' + id}
                    role={selecting() ? 'button' : undefined}
                    tabindex={selecting() ? 0 : undefined}
                    aria-pressed={selecting() ? checked.has(id) : undefined}
                    aria-describedby={item.metadata.pinned ? 'library-pinned' : undefined}
                    inert={busy} draggable={!readOnly && !selecting()}
                    ondragstart={e => drag(e, item)} ondragend={() => { dragged = undefined; target = '' }}
                    onkeydown={event => {
                        if (!selecting() || event.key !== ' ' && event.key !== 'Enter') return
                        event.preventDefault()
                        if (!event.repeat) toggle(id)
                    }}
                    onclick={event => {
                        if (selecting()) { event.preventDefault(); toggle(id); return }
                        if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
                        event.preventDefault()
                        visit(item)
                    }}>
                    {@render card()}
                </a>
            {/if}
            <div class="wf-library-card-detail min-h-8">
                <div class="wf-library-card-meta">
                    {#if item.metadata.pinned}<Pin size={14} class="shrink-0" aria-hidden="true" />{/if}
                    {#if item.availability}
                        <button class="cursor-pointer hover:underline" disabled={busy || selecting()}
                            style:color={item.availability === 'tablet' ? 'var(--red)' : item.availability === 'returning' ? 'var(--blue)' : undefined}
                            onclick={() => visit(item)}>{syncLabel(item)}</button>
                    {:else}
                        <span>{item.kind === 'pdf' ? 'PDF' : item.kind === 'epub' ? 'EPUB' : 'Notebook'}</span>
                        {#if caption(item)}<span class="wf-library-card-caption">{caption(item)}</span>{/if}
                    {/if}
                </div>
                <div inert={selecting()} class:invisible={selecting()}>{@render menu(item, () => void start(item))}</div>
            </div>
        </div>
    {/each}
</div>

<style>
    .bulk-toolbar {
        position: fixed;
        z-index: 20;
        inset-block-end: max(1rem, env(safe-area-inset-bottom));
        inset-inline-start: 50%;
        transform: translateX(-50%);
        display: flex;
        width: max-content;
        max-width: calc(100% - 1.5rem);
        flex-wrap: wrap;
        align-items: center;
        justify-content: center;
        gap: 0.25rem;
        padding: 0.25rem;
        border: 1px solid var(--library-edge);
        border-radius: 12px;
        background: var(--gray-0);
        box-shadow: 0 6px 24px #2426251c;
        font: 500 0.875rem system-ui, sans-serif;
    }
    .bulk-toolbar > span { margin-inline: 0.5rem; color: var(--library-muted); }
    .bulk-action {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 0.375rem;
        min-height: 44px;
        padding-inline: 0.75rem;
        border: 1px solid transparent;
        border-radius: 8px;
        color: #30342e;
        cursor: pointer;
    }
    .bulk-action:enabled:hover { background: var(--library-selection); }
    .bulk-action:disabled { opacity: 0.5; cursor: not-allowed; }
    .bulk-primary { background: var(--library-control); }
    .bulk-folder-wrap { position: relative; display: grid; min-width: 0; }
    .bulk-folder { position: relative; width: 100%; gap: .5rem; padding-inline: .55rem 3.875rem; -webkit-touch-callout: none; }
    .bulk-folder-entry {
        position: absolute;
        inset-block: 0;
        inset-inline-end: 2rem;
        display: grid;
        width: 1.75rem;
        place-items: center;
        border-radius: 8px;
        color: #30342e;
        opacity: 0;
        pointer-events: none;
        cursor: pointer;
    }
    .bulk-folder-entry:focus-visible {
        opacity: 1;
        outline: 2px solid var(--blue);
        outline-offset: -2px;
        pointer-events: auto;
    }
    @media (hover: hover) {
        .bulk-folder-wrap:hover .bulk-folder-entry { opacity: 1; pointer-events: auto; }
        .bulk-folder-wrap:has(.bulk-folder-entry:hover) .bulk-folder { background: var(--library-selection); }
    }
    .bulk-action:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
    .bulk-check {
        display: grid;
        place-items: center;
        flex: none;
        width: 1.25rem;
        height: 1.25rem;
        border: 1px solid #6e756d;
        border-radius: 5px;
        background: #fff;
        color: #fff;
    }
    .bulk-folder .bulk-check { position: absolute; inset-inline-end: calc(2.25rem - 1px); top: 50%; transform: translateY(-50%); }
    .wf-library-cover .bulk-check { position: absolute; z-index: 1; top: 0.5rem; right: 0.5rem; }
    .bulk-check[data-checked='true'] { border-color: #34463b; background: #34463b; }
    .wf-library-folder[data-bulk-selected='true'] { border-color: #647469; background: var(--library-selection); }
    .wf-library-card[data-bulk-selected='true'] .wf-library-cover { outline: 2px solid #647469; outline-offset: 2px; }
</style>
