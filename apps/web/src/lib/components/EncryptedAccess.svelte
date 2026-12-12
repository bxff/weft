<script lang="ts">
    import type { accessFor } from '$lib/keys'

    type Files = { keyFile: string; profile?: string }
    type Client = {
        enroll(relay: string, document: string, pair: () => Promise<string>): Promise<Files>
        verifyKey(file: string, relay: string, token: () => Promise<string>, signal: AbortSignal): Promise<Files>
    }
    const load = Object.values(import.meta.glob<Client>('../../../../../device/target/revisions/client.mjs')).at(0)
    let { access, refresh }: { access: ReturnType<typeof accessFor>; refresh: () => Promise<void> } = $props()
    let notebook = $state('')
    let picker = $state<HTMLInputElement>()
    let files = $state.raw<Files>()
    let busy = $state(false)
    let error = $state('')

    async function run(file?: File) {
        if (!load || !access.current() || busy) return
        busy = true
        error = ''
        const { scope, token, pair, current } = access
        try {
            if (file && file.size > 4096) throw Error()
            const client = await load()
            const result = file ? await client.verifyKey(await file.text(), scope.relay, token, access.signal)
                : await client.enroll(scope.relay, notebook.trim(), pair)
            if (current()) files = result
            if (!file && current()) await refresh()
        } catch {
            error = file ? 'Couldn’t verify this key with the current account.' : 'Couldn’t create the tablet profile.'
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
            <p class="mt-3 text-gray-7">{files.profile
                ? 'Keep the recovery key somewhere safe. The profile holds the same key and a tablet access token. Set its permissions to 0600 on the tablet.'
                : 'Key verified. Save a copy that records the latest synced version.'}</p>
            <div class="mt-3 flex flex-wrap gap-4">
                <button class="wf-link" onclick={() => download('notebook.weft-key', files!.keyFile)}>Save recovery key</button>
                {#if files.profile}
                    <button class="wf-link" onclick={() => download('tablet.json', files!.profile!)}>Save tablet profile</button>
                {/if}
                <button onclick={() => { files = undefined; notebook = '' }}>Done</button>
            </div>
        {:else}
            <p class="mt-3 text-gray-7">Use a separate test library. This profile syncs one notebook and leaves existing Weft copies unchanged.</p>
            <form class="mt-3 flex flex-wrap items-center gap-3" onsubmit={e => { e.preventDefault(); void run() }}>
                <input aria-label="Notebook ID" placeholder="Notebook ID" title="Enter a notebook UUID" pattern={'[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}'} class="w-72 rounded border border-gray-3 bg-gray-0 px-3 py-2" bind:value={notebook} disabled={busy} />
                <button class="wf-link" disabled={busy || !notebook.trim()}>Create profile</button>
            </form>
            <input hidden type="file" accept=".weft-key" bind:this={picker} onchange={e => {
                const file = e.currentTarget.files?.[0]
                e.currentTarget.value = ''
                if (file) void run(file)
            }} />
            <button class="wf-link mt-3" disabled={busy} onclick={() => picker?.click()}>Check a recovery key</button>
            {#if error}<p role="alert" class="mt-2 text-red">{error}</p>{/if}
        {/if}
    </details>
{/if}
