<script lang="ts">
    import type { accessFor } from '$lib/keys'

    type Files = { keyFile: string; profile?: string; held?: number }
    type Client = {
        enroll(relay: string, document: string, pair: () => Promise<string>): Promise<Files>
        useKey(file: string, relay: string, token: () => Promise<string>, signal: AbortSignal,
            action: 'check' | 'sync' | { pair: () => Promise<string> }): Promise<Files>
    }
    const load = Object.values(import.meta.glob<Client>('../../../../../device/target/revisions/client.mjs')).at(0)
    let { access, refresh }: { access: ReturnType<typeof accessFor>; refresh: () => Promise<void> } = $props()
    let notebook = $state('')
    let picker = $state<HTMLInputElement>()
    let files = $state.raw<Files>()
    let busy = $state(false)
    let error = $state('')

    async function run(action: 'create' | 'sync' | 'pair' | File) {
        if (!load || !access.current() || busy) return
        busy = true
        error = ''
        const { scope, token, pair, current } = access
        try {
            if (action instanceof File && action.size > 4096) throw Error()
            const client = await load()
            const result = action === 'create'
                ? await client.enroll(scope.relay, notebook.trim(), pair)
                : await client.useKey(action instanceof File ? await action.text() : files!.keyFile,
                    scope.relay, token, access.signal, action === 'pair' ? { pair } : action === 'sync' ? 'sync' : 'check')
            if (current()) files = result
            if (result.profile && current()) await refresh()
        } catch {
            error = action instanceof File ? 'Couldn’t verify this key with the current account.'
                : action === 'sync' ? 'Couldn’t finish syncing. Try again.' : 'Couldn’t create the tablet profile.'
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
                {:else if files.held === undefined}
                    Key verified. You can now merge tablet edits in this browser.
                {:else if files.held}
                    {files.held === 1 ? 'One tablet version is' : files.held + ' tablet versions are'} still saved separately.
                {:else}
                    No uploaded tablet edits are waiting to merge.
                {/if}
            </p>
            <div class="mt-3 flex flex-wrap gap-4">
                {#if !files.profile}
                    <button class="wf-link" disabled={busy} onclick={() => run('sync')}>Sync changes</button>
                {/if}
                <button class="wf-link" disabled={busy} onclick={() => download('notebook.weft-key', files!.keyFile)}>Save recovery key</button>
                {#if files.profile}
                    <button class="wf-link" onclick={() => download('tablet.json', files!.profile!)}>Save tablet profile</button>
                {/if}
                <button disabled={busy} onclick={() => { files = undefined; notebook = error = '' }}>Done</button>
            </div>
            {#if !files.profile}
                <p class="mt-3 text-gray-7">Another tablet needs an exact copy of this version before it can sync.</p>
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
