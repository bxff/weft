<script module lang="ts">
    export type Card = { id: string; parent: string; name: string; type: string }
    export type CardAction = { kind: 'rename' | 'move' | 'recover' | 'duplicate'; doc: Card } | { kind: 'bulk-move'; ids: string[]; source: string }

    export function folderPath(id: string, docs: Card[]) {
        const trail: { id: string; name: string }[] = []
        const visited = new Set<string>()
        let cursor = id
        while (cursor && !visited.has(cursor)) {
            const folder = docs.find((d) => d.type === 'folder' && d.id === cursor)
            if (!folder) break
            visited.add(cursor)
            trail.unshift({ id: folder.id, name: folder.name })
            cursor = folder.parent
        }
        return trail
    }

    export function moveTargets(library: Card[], ids: readonly string[]) {
        const byId = new Map(library.map(doc => [doc.id, doc]))
        const blocked = new Set(ids)
        return (parent: string) => {
            const visited = new Set<string>()
            let at = parent
            while (at) {
                if (blocked.has(at) || visited.has(at)) return false
                visited.add(at)
                const folder = byId.get(at)
                if (folder?.type !== 'folder') return false
                at = folder.parent
            }
            return true
        }
    }
</script>

<script lang="ts">
    import { onMount, tick } from 'svelte'
    import { ChevronRight, FolderClosed } from '@lucide/svelte'

    let { action, docs, busy, error, close, rename, duplicate, move, recover, match, root = 'Library' }: {
        action: CardAction
        docs: Card[]
        busy: boolean
        error: string
        close: () => void
        rename?: (name: string) => void
        duplicate?: (name: string, id: string) => void
        recover?: (source: string) => void
        match?: { original: string; shapes: number; pages: number } | undefined
        move: (parent: string) => void
        root?: string
    } = $props()

    let dialog: HTMLDialogElement
    let field: HTMLInputElement | undefined = $state()
    let location: HTMLSpanElement | undefined = $state()
    let name = $state('')
    let copyId: string
    let parent = $state('')
    const source = $derived(action.kind === 'bulk-move' ? action.source : action.doc.parent)
    const target = $derived(action.kind === 'bulk-move' ? action.ids.length + (action.ids.length === 1 ? ' item' : ' items')
        : action.doc.type === 'folder' ? 'folder' : action.doc.type === 'notebook' ? 'notebook' : 'file')
    const allows = $derived(moveTargets(docs, action.kind === 'bulk-move' ? action.ids : [action.doc.id]))
    const path = $derived([{ id: '', name: root }, ...folderPath(parent, docs)])
    const parents = $derived(new Set(docs.map(doc => doc.id)))
    const folders = $derived(docs.filter(doc => doc.type === 'folder' && (
        doc.parent === parent || (!parent && !parents.has(doc.parent))
    )).sort((a, b) => a.name.localeCompare(b.name)))

    async function browse(id: string) {
        if (busy || !allows(id)) return
        parent = id
        await tick()
        location?.focus()
    }

    onMount(() => {
        if (action.kind === 'duplicate') {
            copyId = crypto.randomUUID()
            const used = new Set(docs.filter(d => d.parent === source).map(d => d.name))
            for (let i = 1; ; i++) {
                const suffix = i === 1 ? ' copy' : ' copy ' + i
                const title = action.doc.name.slice(0, 256 - suffix.length).replace(/[\ud800-\udbff]$/, '').trimEnd()
                name = title + suffix
                if (!used.has(name)) break
            }
        } else name = action.kind === 'rename' ? action.doc.name : ''
        parent = folderPath(source, docs).at(-1)?.id ?? ''
        const mounted = dialog
        mounted.showModal()
        void tick().then(() => {
            if (field) {
                field.focus()
                field.select()
            } else location?.focus()
        })
        return () => mounted.close()
    })
</script>

{#snippet cancel()}
    <button type="button" class="wf-dialog-button" onclick={close} disabled={busy}>Cancel</button>
{/snippet}

<dialog bind:this={dialog} class="wf-dialog wf-library-dialog" aria-labelledby="library-action-title"
    data-testid={action.kind === 'move' || action.kind === 'bulk-move' ? 'move-dialog' : undefined}
    oncancel={event => {
        event.preventDefault()
        if (!busy) close()
    }}
    onpointerdown={event => {
        if (busy || event.target !== dialog) return
        const bounds = dialog.getBoundingClientRect()
        if (event.clientX < bounds.left || event.clientX > bounds.right ||
            event.clientY < bounds.top || event.clientY > bounds.bottom) close()
    }}>
    {#if action.kind === 'recover'}
        {@const copy = action.doc}
        {@const checked = match?.original === name}
        {@const type = copy.type === 'epub' ? 'EPUB' : copy.type === 'pdf' ? 'PDF' : 'notebook'}
        {@const originals = docs.filter(d => d.type === copy.type && d.id !== copy.id).sort((a, b) => a.name.localeCompare(b.name))}
        <h3 id="library-action-title">Recover shapes</h3>
        <p class="wf-library-move-name">Copy editable shapes to “{copy.name}”</p>
        <label class="block mt-4">
            Original {type}
            <select class="wf-dialog-input" bind:value={name} disabled={busy}>
                <option value="">Choose {type === 'EPUB' ? 'an' : 'a'} {type}</option>
                {#each originals as doc, i (doc.id)}
                    {@const sameName = originals[i - 1]?.name === doc.name || originals[i + 1]?.name === doc.name}
                    <option value={doc.id}>{doc.name}{sameName ? ' · ' + doc.id.slice(0, 8) : ''}</option>
                {/each}
            </select>
        </label>
        {#if error}<p role="alert" class="mt-2">{error}</p>
        {:else if checked && match}
            <p class="mt-2" role="status">Found {match.shapes} editable {match.shapes === 1 ? 'shape' : 'shapes'} in {match.pages} matching {match.pages === 1 ? 'page' : 'pages'}.</p>
            <p class="mt-2">History will link to the original’s earlier versions. Changes to each copy stay separate.</p>
        {:else}
            <p class="mt-2">Choose the original you duplicated on your tablet. Weft checks the pages, backgrounds and photos before copying shapes.</p>
        {/if}
        <div class="wf-dialog-actions">
            {@render cancel()}
            <button type="button" class="wf-dialog-button wf-library-dialog-primary" disabled={busy || !name}
                onclick={() => recover?.(name)}>{checked ? 'Copy editable shapes' : 'Check pages'}</button>
        </div>
    {:else if action.kind === 'rename' || action.kind === 'duplicate'}
        {@const copying = action.kind === 'duplicate'}
        <h3 id="library-action-title">{copying ? 'Duplicate' : 'Rename'} {copying && (action.doc.type === 'pdf' || action.doc.type === 'epub') ? action.doc.type.toUpperCase() : target}</h3>
        {#if copying}
            <p class="mb-3">The copy keeps your editable shapes. Its History links to earlier versions in the original. You can edit each file independently.</p>
        {/if}
        <form onsubmit={event => {
            event.preventDefault()
            if (copying) duplicate?.(name.trim(), copyId)
            else rename?.(name.trim())
        }}>
            <label class="block">
                Name
                <input bind:this={field} bind:value={name} class="wf-dialog-input"
                    maxlength={256} readonly={busy} required />
            </label>
            {#if error}<p class="mt-2" role="alert">{error}</p>{/if}
            <div class="wf-dialog-actions">
                {@render cancel()}
                <button type="submit" class="wf-dialog-button wf-library-dialog-primary" disabled={busy || !name.trim() || name.trim() === action.doc.name}>
                    {copying ? busy ? 'Duplicating…' : 'Duplicate' : busy ? 'Renaming…' : 'Rename'}
                </button>
            </div>
        </form>
    {:else}
        <h3 id="library-action-title">Move {target}</h3>
        {#if action.kind === 'move'}
            <p class="wf-library-move-name" title={action.doc.name}>{action.doc.name}</p>
        {/if}
        <nav class="wf-library-move-path" aria-label="Destination path">
            {#each path as folder, index (folder.id)}
                {#if index > 0}<ChevronRight size={14} aria-hidden="true" />{/if}
                {#if index === path.length - 1}
                    <span bind:this={location} tabindex="-1" aria-current="location" title={folder.name}>{folder.name}</span>
                {:else}
                    <button type="button" disabled={busy || !allows(folder.id)}
                        onclick={() => void browse(folder.id)} title={folder.name}>{folder.name}</button>
                {/if}
            {/each}
        </nav>
        {#if folders.length}
            <ul class="wf-library-move-list" aria-label="Folders">
                {#each folders as folder (folder.id)}
                    <li>
                        <button type="button" class="wf-library-folder" title={folder.name}
                            disabled={busy || !allows(folder.id)}
                            onclick={() => void browse(folder.id)}>
                            <FolderClosed size={20} class="shrink-0" aria-hidden="true" />
                            <span class="wf-library-folder-name">{folder.name}</span>
                            <ChevronRight size={16} class="ml-auto shrink-0" aria-hidden="true" />
                        </button>
                    </li>
                {/each}
            </ul>
        {:else}
            <p class="wf-library-move-empty">No subfolders</p>
        {/if}
        {#if error}<p class="mt-2" role="alert">{error}</p>{/if}
        <div class="wf-dialog-actions">
            {@render cancel()}
            <button type="button" class="wf-dialog-button wf-library-dialog-primary"
                disabled={busy || !allows(parent) || parent === source}
                onclick={() => void move(parent)}>
                {busy ? 'Moving…' : 'Move here'}
            </button>
        </div>
    {/if}
</dialog>
