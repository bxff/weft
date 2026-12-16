<script lang="ts">
    import { FolderPlus, SquarePen } from '@lucide/svelte'
    import type { Snippet } from 'svelte'

    type Kind = 'notebook' | 'folder'
    let { submit, disabled = false, upload, sort, trashTool, searchTool }: {
        submit: (kind: Kind, name: string, document: string) => Promise<boolean | void>
        disabled?: boolean
        upload?: Snippet
        sort?: Snippet
        trashTool?: Snippet
        searchTool?: Snippet
    } = $props()

    let draft = $state<{ kind: Kind; name: string; id: string }>()
    let saving = $state(false)

    function start(kind: Kind) {
        draft = { kind, name: '', id: crypto.randomUUID() }
    }

    async function save() {
        if (!draft || saving || disabled) return
        saving = true
        try {
            const { kind, name, id } = draft
            if (await submit(kind, name.trim() || (kind === 'folder' ? 'New folder' : 'Untitled'), id)) draft = undefined
        } finally {
            saving = false
        }
    }
</script>

{#if draft}
    <form class="flex flex-wrap items-center gap-2" onsubmit={e => { e.preventDefault(); void save() }}>
        <!-- svelte-ignore a11y_autofocus -->
        <input autofocus bind:value={draft.name} maxlength="256" disabled={saving || disabled}
            placeholder={draft.kind === 'folder' ? 'Folder name' : 'Notebook name'}
            onkeydown={e => { if (e.key === 'Escape' && !e.isComposing) draft = undefined }}
            class="max-w-full border px-2.5 py-1.5 text-sm outline-none focus:border-[var(--blue)]"
            style="border-color: var(--gray-3); border-radius: var(--radius); background: var(--gray-0); color: var(--gray-b)"
        />
        <button type="submit" class="wf-library-action wf-library-action--primary cursor-pointer" disabled={saving || disabled}>Create</button>
        <button type="button" class="wf-library-action cursor-pointer" disabled={saving} onclick={() => draft = undefined}>Cancel</button>
    </form>
{:else}
    <div class="wf-library-tools" role="group" aria-label="Library tools">
        <button class="wf-library-tool" aria-label="New notebook" data-tooltip="New notebook" {disabled} onclick={() => start('notebook')}>
            <SquarePen size={16} aria-hidden="true" />
        </button>
        {@render upload?.()}
        <button class="wf-library-tool" aria-label="New folder" data-tooltip="New folder" {disabled} onclick={() => start('folder')}>
            <FolderPlus size={16} aria-hidden="true" />
        </button>
        {@render trashTool?.()}
        {@render searchTool?.()}
        {@render sort?.()}
    </div>
{/if}
