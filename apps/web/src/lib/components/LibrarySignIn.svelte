<script lang="ts">
    import { onMount } from 'svelte'
    import type { Access } from '$lib/keys'
    import RecoveryCode from './RecoveryCode.svelte'
    import { LibraryAccess, newCode, codeKey, passkey, supportsPasskeys } from '$lib/library-access'
    import type { openBrowser, Library } from '../../../../../device/revisions/client'

    type Opened = Awaited<ReturnType<typeof openBrowser>>
    let { access, identity, settings, recovering, ready }: {
        access: Access
        identity: string | null
        settings: boolean
        recovering: boolean
        ready: (opened: Opened, account: LibraryAccess) => void
    } = $props()

    const hosted = $derived(['https://api.weft.page', 'https://weft.page'].includes(access.scope.relay))
    const supported = $derived(supportsPasskeys())
    const client = () => import('../../../../../device/revisions/client')
    let account = $state.raw<LibraryAccess>()
    let imported = $state.raw<{ library: Library; file: string }>()
    let busy = $state(true)
    let accepted = $state(false)
    let error = $state('')
    let code = $state('')
    let saved = $state(false)
    let input = $state('')
    let enter = $state<'recovery' | 'link'>()

    function show(opened: Opened) {
        if (access.current()) ready(opened, account!)
        else if ('book' in opened) opened.book.close()
        else opened.close()
    }

    async function recover(file: string, online = false) {
        const { scope, signal, token } = access
        const mode = access.localOnly || !navigator.onLine ? 'local' : online ? 'online' : 'prefer-online'
        const opened = await (await client()).openBrowser(file, scope.relay, token, signal, scope.key, mode)
        if (!online && !('book' in opened)) {
            try { await account!.remember() }
            catch (cause) { opened.close(); throw cause }
        }
        return opened
    }

    onMount(() => {
        void resume(recovering)
        return () => imported?.library.close()
    })

    async function resume(manual = false) {
        busy = true
        error = ''
        try {
            account = await LibraryAccess.load(access)
            if (manual) return
            const file = await account.saved()
            if (file) show(await recover(file))
        } catch {
            error = 'Couldn’t open your library. Check your connection and try again.'
        } finally { busy = false }
    }

    async function setup() {
        if (busy || !account || !access.signedIn()) return
        error = ''
        busy = true
        let opened: Opened | undefined
        let prepared = false
        try {
            const method = code ? 'recovery' : 'passkey'
            const key = code ? await codeKey(code) : await passkey(access, identity || 'Weft')
            prepared = true
            if (imported) {
                await account.prepare(imported.file, method, key, false)
                opened = imported.library
                imported = undefined
            } else {
                const { scope, token, signal } = access
                opened = await (await client()).openBrowser(undefined, scope.relay, token, signal, scope.key, 'online',
                    file => account!.prepare(file, method, key))
                if ('book' in opened) throw Error()
                await account.confirm(opened.keyFile)
            }
            show(opened)
        } catch (cause) {
            if (opened && !('book' in opened)) opened.close()
            const { status, capacity } = cause as { status?: number; capacity?: boolean }
            error = !prepared ? 'Couldn’t save a passkey. Try again or use a recovery code.'
                : capacity ? 'This Weft server is at capacity. Try again later.'
                : status === 507 ? 'There isn’t enough storage to create a library.'
                : 'Couldn’t confirm setup. Check your connection and try again.'
            // The relay might have saved the library before the connection dropped.
            if (prepared && (!status || status === 409 || status >= 500 && status !== 507) && access.signedIn()) {
                imported?.library.close()
                imported = undefined
                code = ''
                saved = false
                const previous = error
                await resume()
                if (!error && !account?.enrolled) error = previous
            }
        } finally { busy = false }
    }

    async function connect(method: 'passkey' | 'recovery' | 'link') {
        if (!account || busy) return
        busy = true
        error = ''
        try {
            const key = method === 'passkey' ? (await passkey(access, undefined, account.credential)).key : input
            show(await recover(await account.connect(method, key)))
        } catch {
            error = method === 'passkey' ? 'Couldn’t use that passkey. Try again or use a code.'
                : 'Couldn’t open your library. Check the code and try again.'
        } finally { busy = false }
    }

    async function choose(file: File) {
        if (!account || busy) return
        busy = true
        error = ''
        try {
            const text = await (await client()).readRecoveryFile(file)
            const opened = await recover(text, true)
            if ('book' in opened || access.localOnly) show(opened)
            else if (access.current()) {
                try { await opened.verifyPins() }
                catch (cause) { opened.close(); throw cause }
                imported = { library: opened, file: text }
                code = ''
                saved = false
                enter = undefined
            }
            else opened.close()
        } catch (cause) {
            error = (cause as { status?: number }).status === 423 ? 'Sync the missing notebooks on your tablet and try again.'
                : 'Couldn’t verify this key with the current account.'
        }
        finally { busy = false }
    }
</script>

<div class="max-w-md text-sm leading-relaxed text-gray-7">
    {#if busy}
        <p role="status">Opening your library…</p>
    {:else if !account || account.recognized && error && !imported && !recovering}
        <button class="wf-link" onclick={() => resume(recovering)}>Try again</button>
    {:else if access.localOnly || !navigator.onLine}
        <p>Connect to the internet to set up this browser.</p>
        <button class="wf-link" onclick={() => location.reload()}>Reconnect</button>
    {:else if imported || !account.existing}
        <form onsubmit={event => { event.preventDefault(); void setup() }}>
            {#if imported && account.enrolled}
                <p class="mb-4">This file opens your library. Setting up sign-in again will replace your passkey and recovery code. Other browsers will need to sign in again.</p>
            {/if}
            {#if code}
                <p>Save this recovery code in your password manager. You’ll need it if you lose access to this browser. Weft can’t replace it.</p>
                <RecoveryCode {code} />
                <label class="block"><input type="checkbox" bind:checked={saved} required /> I’ve saved my recovery code</label>
            {:else}
                <p>{supported ? 'Save a passkey to open your notes on your other devices.' : 'Save a recovery code to open your notes on your other devices.'} Weft encrypts your notes on this device.</p>
            {/if}
            {#if hosted && !imported}
                <label class="mt-3 block"><input type="checkbox" required bind:checked={accepted} /> I agree to the
                    <a href="/terms" class="wf-link" target="_blank" rel="noopener">Hosted Terms</a>.
                </label>
            {/if}
            <div class="mt-5 flex flex-wrap items-center gap-4">
                {#if code || supported}
                    <button class="wf-library-action wf-library-action--primary" disabled={!!code && !saved || hosted && !imported && !accepted}>
                        {code ? imported ? 'Open library' : 'Create library' : 'Save passkey'}
                    </button>
                {/if}
                {#if imported}
                    <button type="button" class="wf-nav" onclick={() => { imported?.library.close(); imported = undefined; code = error = '' }}>Cancel</button>
                {/if}
                {#if code && supported}
                    <button type="button" class="wf-link" onclick={() => { code = ''; saved = false }}>Use a passkey</button>
                {:else if !code}
                    <button type="button" class="wf-link" onclick={() => { code = newCode(); error = '' }}>Use a recovery code</button>
                {/if}
            </div>
        </form>
    {:else if account.enrolled && !recovering}
        {#if enter}
            <form onsubmit={event => { event.preventDefault(); void connect(enter!) }}>
                {#if enter === 'link'}
                    <p class="mb-3">On a device where you can see your notes, choose <strong>Settings → Link another browser</strong>.</p>
                {/if}
                <label>{enter === 'link' ? 'Link code' : 'Recovery code'}
                    <input type="text" class="wf-dialog-input" spellcheck="false" autocomplete="off" bind:value={input} required />
                </label>
                <div class="mt-4 flex items-center gap-4">
                    <button class="wf-library-action wf-library-action--primary" disabled={!input.trim()}>Open library</button>
                    <button type="button" class="wf-link" onclick={() => { enter = undefined; input = error = '' }}>Back</button>
                </div>
            </form>
        {:else}
            <p>{account.passkey && supported ? 'Use your Weft passkey to open your notes in this browser.' : 'Use your recovery code or link this browser from a device that already has your notes.'}</p>
            <div class="mt-5 flex flex-wrap items-center gap-4">
                {#if account.passkey && supported}
                    <button class="wf-library-action wf-library-action--primary" onclick={() => connect('passkey')}>Use passkey</button>
                {/if}
                {#if account.recovery}
                    <button class="wf-link" onclick={() => { enter = 'recovery'; error = '' }}>Use a recovery code</button>
                {/if}
                <button class="wf-link" onclick={() => { enter = 'link'; error = '' }}>Link this browser</button>
            </div>
        {/if}
    {:else if !settings}
        <p>Finish setting up your existing library in <a class="wf-link" href="/settings">Settings</a>.</p>
    {/if}
    {#if settings && account && !imported && !busy}
        <details class="mt-6" open={recovering || account.existing && !account.enrolled}>
            <summary class="cursor-pointer">Recover from a file</summary>
            <label class="mt-3 block">Choose your library or notebook <code>.weft-key</code> file.
                <input class="mt-2 block" type="file" accept=".weft-key" onchange={event => {
                    const file = event.currentTarget.files?.[0]
                    event.currentTarget.value = ''
                    if (file) void choose(file)
                }} />
            </label>
        </details>
    {/if}
    {#if error}<p role="alert" class="mt-3 text-red">{error}</p>{/if}
</div>
