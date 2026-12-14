<script lang="ts">
    import { type LibraryAccess, codeKey, newCode } from '$lib/library-access'
    import type { Library } from '../../../../../device/revisions/client'

    let { library, account, download, current, changed, done, reconnect, recover }: {
        library: Library
        account: LibraryAccess
        download: (name: string, data: string) => void
        current: () => boolean
        changed: (library: Library) => void
        done: () => void
        reconnect: (file: File) => void
        recover: () => void
    } = $props()

    let code = $state('')
    let change = $state.raw<Awaited<ReturnType<Library['prepareRotation']>>>()
    let busy = $state(false)
    let downloaded = $state(false)
    let uncertain = $state(false)
    let rotated = $state(false)
    let error = $state('')
    let waiting = $state<string[]>([])
    let offerHosted = $state(false)
    let profile = $state('')
    let picker: HTMLInputElement

    async function save(hosted = false) {
        if (busy) return
        busy = true
        error = ''
        waiting = []
        offerHosted = false
        try {
            const file = hosted ? await library.hostedExportKey() : await library.verifiedKeyFile()
            if (hosted && !await account.sameProfile()) throw Error('Library changed')
            if (current()) download(hosted ? 'hosted-library.weft-key' : 'library.weft-key', file)
        } catch (cause) {
            if (cause instanceof Error && 'pendingDocument' in cause) error = cause.message
            else if (!hosted && (cause as { status?: number })?.status === 423) {
                offerHosted = true
                error = 'Sync the remaining notebooks from your tablet to verify the full library.'
            } else {
                const same = navigator.onLine ? await account.sameProfile().catch(() => undefined) : undefined
                if (!current()) return
                error = same === false ? 'Your library key changed. Reload Settings and save the current key before exporting.'
                    : same ? 'Couldn’t verify every notebook. Sync your changes and try again before exporting.'
                    : 'Couldn’t verify your recovery key. Reconnect and try again before exporting.'
            }
        } finally { busy = false }
    }

    async function prepare() {
        if (busy) return
        busy = true
        error = ''
        waiting = []
        offerHosted = false
        try {
            code = newCode()
            const key = await codeKey(code)
            change = await library.prepareRotation(file => account.prepare(file, 'recovery', key))
        } catch (cause) {
            if (!current()) return
            if (cause instanceof Error && 'pendingDocument' in cause) error = cause.message
            else if ((cause as { status?: number })?.status === 423) {
                waiting = library.list().filter(item => item.availability).map(item =>
                    item.metadata.visibleName + (item.trashed ? ' (Trash)' : item.excluded ? ' (paused)' : ''))
                error = 'Your key hasn’t changed. Sync these files from your tablet first.'
            } else error = 'Couldn’t prepare a new key. Sync your changes and try again.'
        } finally { busy = false }
    }

    async function choose(file: File) {
        busy = true
        error = ''
        waiting = []
        try {
            // File.text() silently drops a UTF-8 byte order mark.
            const text = file.size <= (change ? 4096 : 1 << 20)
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
            const next = await change.activate(text, saved => account.confirm(saved))
            if (!current()) return next.close()
            changed(next)
            change = undefined
            uncertain = false
            rotated = true
        } catch (cause) {
            uncertain = change?.submitted ?? false
            const status = (cause as { status?: number }).status
            if (!change) error = 'Couldn’t update this profile. Check your connection and choose the last profile installed on this tablet.'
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
        <p>Changing the library key disconnects other browsers and removes your password, passkey and recovery code. Save this new code and the key file before you switch.</p>
        <code class="wf-icode my-3 block select-all break-all">{code}</code>
    {:else if profile}
        <p>Keep <code>updated-tablet.json</code> private. <a class="wf-link" href="/docs/self-hosting#install-an-updated-profile" target="_blank" rel="noopener">Install it over USB</a> on the same tablet.</p>
    {:else}
        {#if rotated}
            <p role="status">Key changed. Use the new recovery code on your other devices.</p>
        {:else}
            <p>Store your recovery key somewhere private. Anyone with this file can read your notebook exports.</p>
            <p class="mt-3">Changing the key protects future edits. Anyone with the old key can still read copies they already have.</p>
        {/if}
        <p class="mt-3">If tablet access expired, choose <strong>Reconnect tablet</strong>. {#if library.hasChangedKey}After a key change, choose <strong>Update tablet profile</strong>. {/if}Select the last profile installed on that tablet (<code>tablet.json</code> or <code>updated-tablet.json</code>).</p>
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
            <button class="wf-link" onclick={() => save()}>Save recovery key</button>
            <button class="wf-link" onclick={recover}>Recover from a file</button>
            {#if !rotated && navigator.locks}
                <button class="wf-link" onclick={prepare}>Change library key</button>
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
    {#if offerHosted && !profile}
        <p class="mt-3">For a partial export, you can save the current key without checking each notebook’s latest edits.
            <button class="wf-link" disabled={busy} onclick={() => save(true)}>Save key for hosted files</button>
        </p>
    {/if}
    {#if waiting.length}
        <ul class="my-3 max-h-40 list-disc overflow-auto pl-5 wrap-anywhere">
            {#each waiting as name}<li>{name}</li>{/each}
        </ul>
        <a class="wf-link" href="/docs/self-hosting#change-your-recovery-key" target="_blank" rel="noopener">Missing a tablet or out of space?</a>
    {/if}
</section>
