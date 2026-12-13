<script lang="ts">
    import type { Library } from '../../../../../device/revisions/client'

    let { library, download, current, changed, done, reconnect }: {
        library: Library
        download: (name: string, data: string) => void
        current: () => boolean
        changed: (library: Library) => void
        done: () => void
        reconnect: (file: File) => void
    } = $props()

    let change = $state.raw<Awaited<ReturnType<Library['prepareRotation']>>>()
    let busy = $state(false)
    let downloaded = $state(false)
    let unchecked = $state(false)
    let uncertain = $state(false)
    let rotated = $state(false)
    let error = $state('')
    let profile = $state('')
    let picker: HTMLInputElement

    async function save() {
        if (busy) return
        busy = true
        unchecked = false
        error = ''
        try {
            const file = await library.verifiedKeyFile()
            if (current()) download('library.weft-key', file)
        } catch (cause) {
            unchecked = true
            error = (cause as { status?: number })?.status === 423 ? 'Some items are still on your tablet. Sync them to check every notebook.'
                : 'Couldn’t check every notebook. You can save your existing key now and try again after syncing.'
        } finally { busy = false }
    }

    async function prepare() {
        if (busy) return
        busy = true
        unchecked = false
        error = ''
        try {
            change = await library.prepareRotation()
        } catch (cause) {
            error = (cause as { status?: number })?.status === 423 ? 'Sync the items marked Not syncing before changing your key.'
                : 'Couldn’t prepare a new key. Sync your changes and try again.'
        } finally { busy = false }
    }

    async function choose(file: File) {
        busy = true
        unchecked = false
        error = ''
        try {
            // File.text() silently drops a UTF-8 byte order mark.
            const text = file.size <= (change ? 4096 : 8192)
                ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(await file.arrayBuffer()) : ''
            if (!current()) return
            if (!change) {
                await library.refresh()
                if (current()) profile = JSON.stringify(library.renewTablet(text))
                return
            }
            if (text !== change.keyFile) {
                error = 'Choose the new key you just saved.'
                return
            }
            const next = await change.activate(text)
            if (!current()) return next.close()
            changed(next)
            change = undefined
            uncertain = false
            rotated = true
        } catch (cause) {
            uncertain = change?.submitted ?? false
            const status = (cause as { status?: number }).status
            if (!change) error = 'Couldn’t update this profile. Check your connection and choose this tablet’s original file.'
            else if (!uncertain) {
                error = status === 507 ? 'There isn’t enough storage to change keys.'
                    : 'Couldn’t switch keys. Sync your changes and start again.'
                change = undefined
                downloaded = false
            } else error = 'Couldn’t confirm the change. Keep both keys and choose the new one again.'
        } finally { busy = false }
    }
</script>

<section aria-label="Recovery key" class="max-w-md text-gray-7">
    <input hidden type="file" accept={change ? '.weft-key' : '.json'} bind:this={picker} onchange={event => {
        const file = event.currentTarget.files?.[0]
        event.currentTarget.value = ''
        if (file && !busy) void choose(file)
    }} />
    {#if change}
        <p>Save the new key, then choose that file to switch. Keep your current key until the change is confirmed.</p>
    {:else if profile}
        <p>Keep this file private. <a class="wf-link" href="/docs/self-hosting#install-an-encrypted-profile" target="_blank" rel="noopener">Install it over USB</a> on the same tablet.</p>
    {:else}
        {#if rotated}
            <p role="status">Key changed. Open the new file on your other devices.</p>
        {:else}
            <p>Changing the key protects future edits. Anyone with the old key can still read copies they already have.</p>
        {/if}
        <p class="mt-3">If tablet access expired, choose <strong>Reconnect tablet</strong> and select its original <code>tablet.json</code>. Install the new profile on that same tablet.</p>
    {/if}
    <div class="mt-5 flex flex-wrap items-center gap-5">
        {#if busy}
            <span role="status">{change ? 'Checking the new key…' : 'Checking the library…'}</span>
        {:else if change}
            <button class="wf-link" onclick={() => {
                download('new-library.weft-key', change!.keyFile)
                downloaded = true
            }}>Save new key</button>
            {#if downloaded}
                <button class="wf-link" onclick={() => picker.click()}>Choose key and switch</button>
            {/if}
        {:else if profile}
            <button class="wf-link" onclick={() => download('updated-tablet.json', profile)}>Save updated profile</button>
            <button class="wf-link" onclick={() => profile = ''}>Update another tablet</button>
        {:else}
            <button class="wf-link" onclick={save}>Save recovery key</button>
            {#if unchecked}
                <button class="wf-link" onclick={() => download('existing-library.weft-key', library.keyFile)}>Save existing key</button>
            {/if}
            {#if !rotated && navigator.locks}
                <button class="wf-link" onclick={prepare}>Change recovery key</button>
            {/if}
            <label class="wf-link cursor-pointer focus-within:underline">
                Reconnect tablet
                <input type="file" class="sr-only" accept=".json" onchange={e => {
                    const file = e.currentTarget.files?.[0]
                    if (file) reconnect(file)
                }} />
            </label>
            {#if library.hasChangedKey}
                <button class="wf-link" onclick={() => picker.click()}>Update tablet profile</button>
            {/if}
        {/if}
        {#if !busy && !uncertain}
            <button class="wf-nav" onclick={done}>{change ? 'Cancel' : 'Done'}</button>
        {/if}
    </div>
    {#if error}<p role="alert" class="mt-3 text-red">{error}</p>{/if}
</section>
