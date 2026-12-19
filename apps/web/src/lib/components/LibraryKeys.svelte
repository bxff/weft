<script lang="ts">
    import { onMount, tick } from 'svelte'
    import RecoveryCode from './RecoveryCode.svelte'
    import RotationProgress from './RotationProgress.svelte'
    import { type LibraryAccess, codeKey, newCode } from '$lib/library-access'
    import type { Library, TransferProgress } from '../../../../../device/revisions/client'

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
    let progress = $state.raw<TransferProgress>()
    let switching = $state(false)

    onMount(() => {
        void account.transferProgress().then(prior => {
            if (current() && !busy && !change) progress = prior
        }).catch(() => { error = 'Couldn’t read key change progress. Reload Settings and try again.' })
    })

    async function report(next: TransferProgress) {
        // A receipt includes the entire selection. Persist its boundaries and
        // at most 128 intermediate steps. A reload rechecks the unsaved suffix.
        const receipt = next.receipt
        if (!receipt || receipt.verified === 0 || receipt.verified === receipt.pins.length ||
            receipt.verified % Math.ceil(receipt.pins.length / 128) === 0)
            await account.saveProgress(next)
        progress = next
    }

    async function dismiss() {
        if (change && !change.submitted) {
            busy = true
            try { await account.saveProgress() }
            catch { error = 'Couldn’t clear key change progress. Reload Settings to continue.'; return }
            finally { busy = false }
        }
        done()
    }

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
            const prior = await account.transferProgress()
            change = await library.prepareRotation(file => account.prepare(file, 'recovery', key), { prior, report })
        } catch (cause) {
            if (!current()) return
            if (cause instanceof Error && 'pendingDocument' in cause) error = cause.message
            else if ((cause as { status?: number })?.status === 413)
                error = 'This key change exceeds the relay’s size limit. Your current key is still active.'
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
            switching = true
            const next = await change.activate(text, saved => account.confirm(saved))
            if (!current()) return next.close()
            changed(next)
            change = undefined
            uncertain = false
            rotated = true
            try {
                await account.saveProgress()
                progress = undefined
            } catch { error = 'The key changed. Reload Settings to finish verification.' }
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
        } finally { busy = switching = false }
    }
</script>

<div class="wf-library-toolbar">
    <h1 class="wf-library-heading">{change ? 'Change library key' : profile ? 'Update your tablet' : 'Recovery key'}</h1>
    {#if !busy && !uncertain}<button class="wf-nav" onclick={dismiss}>{change ? 'Cancel' : 'Done'}</button>{/if}
</div>

<div class="wf-settings text-gray-7" aria-busy={busy}>
    <input hidden type="file" accept={change ? '.weft-key' : '.json'} bind:this={picker} onchange={event => {
        const file = event.currentTarget.files?.[0]
        event.currentTarget.value = ''
        if (file && !busy) void choose(file)
    }} />
    {#if change}
        <section>
            <h2>Save your new recovery code</h2>
            <p>You’ll need this code to open your notes on other devices. Your current password, passkey and recovery code will stop working.</p>
            <RecoveryCode {code} />
        </section>
        <section>
            <h2>Save and verify your key</h2>
            <p>Download the new key, then select the file to confirm you have it. Keep your old key for earlier exports.</p>
            <button class="wf-link" disabled={busy} onclick={() => {
                download('new-library.weft-key', change!.keyFile)
                downloaded = true
            }}>Save new key</button>
            {#if downloaded}
                <button class="wf-link ml-4" disabled={busy} onclick={() => picker.click()}>Choose key and switch</button>
            {/if}
        </section>
    {:else if profile}
        <section>
            <p>Save <code>updated-tablet.json</code> and <a class="wf-link" href="/docs/self-hosting#install-an-updated-profile" target="_blank" rel="noopener">install it over USB</a> on the same tablet. Keep the file private.</p>
            <button class="wf-link" onclick={() => download('updated-tablet.json', profile)}>Save updated profile</button>
            <button class="wf-link ml-4" onclick={() => profile = ''}>Update another tablet</button>
        </section>
    {:else}
        {#if rotated}
            <p role="status">Key changed. Sign in on your other devices with the new recovery code. Replace and revoke old <button class="wf-link" disabled={busy} onclick={async () => {
                done()
                await tick()
                document.getElementById('devices')?.focus()
            }}>API keys</button>.</p>
        {/if}
        <section>
            <h2>Notebook exports</h2>
            <p>Save a key with each export. Anyone with both files can read your notes, so keep them in separate places.</p>
            <div class="flex flex-wrap gap-x-5 gap-y-3">
                <button class="wf-link" disabled={busy} onclick={() => save()}>Save recovery key</button>
                <button class="wf-link" disabled={busy} onclick={recover}>Recover from a file</button>
            </div>
            {#if offerHosted}
                <p>Some notebooks are only on your tablet. You can save a key for the hosted files without verifying every notebook.</p>
                <button class="wf-link" disabled={busy} onclick={() => save(true)}>Save key for hosted files</button>
            {/if}
        </section>
        <section>
            <h2>Your tablet</h2>
            <p>If access expired, reconnect with the last profile you installed on the tablet.{#if library.hasChangedKey} If you changed the library key, update the profile first.{/if}</p>
            <div class="flex flex-wrap gap-x-5 gap-y-3">
                <label class="wf-link cursor-pointer focus-within:underline">
                    Reconnect tablet
                    <input type="file" class="sr-only" accept=".json" disabled={busy} onchange={e => {
                        const file = e.currentTarget.files?.[0]
                        if (file) reconnect(file)
                    }} />
                </label>
                {#if library.hasChangedKey}
                    <button class="wf-link" disabled={busy} onclick={() => picker.click()}>Update tablet profile</button>
                {/if}
            </div>
        </section>
        {#if !rotated && navigator.locks}
            <section>
                <h2>Replace a lost key</h2>
                <p>Changing the key protects future edits. You’ll need to reconnect your devices and replace your API keys. Existing copies stay readable with the old key.</p>
                <button class="wf-link" disabled={busy} onclick={prepare}>{progress ? 'Resume key change' : 'Change library key'}</button>
            </section>
        {/if}
    {/if}
    {#if busy}<p role="status">{change ? 'Checking the new key…' : 'Checking the library…'}</p>{/if}
    {#if progress && !rotated && !profile}
        <RotationProgress {progress} verifying={switching || uncertain} />
    {/if}
    {#if error}<p role="alert" class="text-red">{error}</p>{/if}
    {#if waiting.length}
        <ul class="my-3 max-h-40 list-disc overflow-auto pl-5 wrap-anywhere">
            {#each waiting as name}<li>{name}</li>{/each}
        </ul>
        <a class="wf-link" href="/docs/self-hosting#change-your-recovery-key" target="_blank" rel="noopener">Missing a tablet or out of space?</a>
    {/if}
</div>
