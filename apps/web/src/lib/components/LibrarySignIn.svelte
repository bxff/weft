<script lang="ts">
    import { onMount } from 'svelte'
    import { clerkEnabled } from '$lib/auth'
    import { selfHostSignIn } from '$lib/library-link'
    import type { Access } from '$lib/keys'
    import LibraryPassword from './LibraryPassword.svelte'
    import RecoveryCode from './RecoveryCode.svelte'
    import { LibraryAccess, newCode, codeKey, newPassword, passkey, supportsPasskeys } from '$lib/library-access'
    import type { openBrowser, Library } from '../../../../../device/revisions/client'

    type Opened = Awaited<ReturnType<typeof openBrowser>>
    let { access, journal, identity, settings, recovering, ready }: {
        access: Access
        journal: AbortSignal
        identity: string | null
        settings: boolean
        recovering: boolean
        ready: (opened: Opened, account: LibraryAccess) => void
    } = $props()

    const hosted = $derived(['https://api.weft.page', 'https://weft.page'].includes(access.scope.relay))
    const supported = $derived(supportsPasskeys())
    const client = () => import('../../../../../device/revisions/client')
    let account = $state.raw<LibraryAccess>()
    let imported = $state.raw<{ library: Library; file: string; deferred: number }>()
    let busy = $state(true)
    let accepted = $state(false)
    let error = $state('')
    let code = $state('')
    let saved = $state(false)
    let input = $state('')
    let otherMethods = $state(false)
    let enter = $state<'recovery' | 'link'>()

    function show(opened: Opened) {
        if (access.current()) ready(opened, account!)
        else if ('book' in opened) opened.book.close()
        else opened.close()
    }

    async function recover(file: string, online = false) {
        const { scope, token } = access
        const mode = access.localOnly || !navigator.onLine ? 'local' : online ? 'online' : 'prefer-online'
        const opened = await (await client()).openBrowser(file, scope.relay, token, journal, scope.key, mode)
        if (!online && !('book' in opened)) {
            try { await account!.remember() }
            catch (cause) { opened.close(); throw cause }
        }
        return opened
    }

    // Svelte teardown can see the previous reactive value of imported
    // when ready() unmounts this form in the same update.
    let handedOff = false
    onMount(() => {
        void resume(recovering)
        return () => { if (!handedOff) imported?.library.close() }
    })

    async function resume(manual = false) {
        busy = true
        error = ''
        try {
            account = await LibraryAccess.load(access, !settings)
            if (manual) return
            const file = await account.saved()
            if (file) show(await recover(file))
        } catch (cause) {
            // A restored relay rejects old sessions. Signing out here would erase the local key.
            if ((cause as { status?: number })?.status === 401 && access.current() && !clerkEnabled())
                return selfHostSignIn(settings)
            error = settings && !account ? 'Couldn’t check your sign-in settings. Check your connection and try again.'
                : 'Couldn’t open your library. Check your connection and try again.'
        } finally { busy = false }
    }

    const needConsent = $derived(hosted && !imported && !accepted)
    async function setup(method: 'password' | 'passkey' | 'recovery', value = '') {
        if (busy || !account || !access.signedIn() || needConsent) return
        error = ''
        busy = true
        let opened: Opened | undefined
        let prepared = false
        try {
            const key = method === 'password' ? await newPassword(value, access.signal)
                : method === 'recovery' ? await codeKey(code) : await passkey(access, identity || 'Weft')
            if (!access.signedIn()) return
            prepared = true
            if (account.upgrading) {
                if (method !== 'password') throw Error()
                const { file, ticket } = await account.transfer()
                const previous = await recover(file, true)
                if ('book' in previous) { previous.book.close(); throw Error() }
                try {
                    const rotation = await previous.prepareRotation(async updated => ({
                        ...await account!.prepare(updated, 'password', key), ticket,
                    }))
                    opened = await rotation.activate(rotation.keyFile, updated => account!.confirm(updated))
                } finally { previous.close() }
            } else if (imported) {
                await account.prepare(imported.file, method, key, false)
                opened = imported.library
                handedOff = true
                imported = undefined
            } else {
                const { scope, token } = access
                opened = await (await client()).openBrowser(undefined, scope.relay, token, journal, scope.key, 'online',
                    file => account!.prepare(file, method, key))
                if ('book' in opened) throw Error()
                await account.confirm(opened.keyFile)
            }
            show(opened)
        } catch (cause) {
            if (opened && !('book' in opened)) opened.close()
            const { status, capacity } = cause as { status?: number; capacity?: boolean }
            error = !prepared ? method === 'passkey' ? 'Couldn’t save a passkey. Try again or use a recovery code.'
                : 'Couldn’t set up encryption in this browser. Try again.'
                : account.upgrading && status === 403 ? 'Sign out and sign back in to confirm this upgrade.'
                : account.upgrading && status === 507 ? 'There isn’t enough space to finish the upgrade. Contact support. Your existing notes are unchanged.'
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

    async function connect(method: 'password' | 'passkey' | 'recovery' | 'link', value = input) {
        if (!account || busy) return
        busy = true
        error = ''
        try {
            const key = method === 'passkey' ? (await passkey(access, undefined, account.credential)).key : value
            show(await recover(await account.connect(method, key)))
        } catch {
            error = account?.recognized ? 'Couldn’t open your library. Check your connection and try again.'
                : method === 'passkey' ? 'Couldn’t use that passkey. Try again or use a code.'
                : method === 'password' ? 'Couldn’t open your library. Check your Weft password and try again.'
                : 'Couldn’t open your library. Check the code and try again.'
        } finally { busy = false }
    }

    async function choose(file?: File) {
        if (!account || busy) return
        busy = true
        error = ''
        try {
            const text = file ? await (await client()).libraryBackup(file, access.scope.relay) : await account.recoveryFile()
            const opened = await recover(text, true)
            if ('book' in opened || access.localOnly) show(opened)
            else if (access.current()) {
                try {
                    const deferred = await opened.verifyPins({ deferUnavailable: true })
                    if (!access.current()) return opened.close()
                    imported = { library: opened, file: text, deferred }
                } catch (cause) { opened.close(); throw cause }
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
        <p role="status">{account?.upgrading ? 'Checking and securing your existing notebooks. Keep this tab open.' : 'Opening your library…'}</p>
    {:else if !account || account.recognized && error && !imported && !recovering}
        <button class="wf-link" onclick={() => resume(recovering)}>Try again</button>
    {:else if access.localOnly || !navigator.onLine}
        {#if !access.localOnly}
            <p>Reconnect to Weft to set up this browser.</p>
            <button class="wf-link" onclick={() => location.reload()}>Reconnect</button>
        {/if}
    {:else if account.upgrading}
        <h2 class="mb-2 text-lg font-semibold">Protect your existing notes</h2>
        <p>Choose a Weft password to open your notebooks on new devices. This browser will download and verify your library. Large libraries can take a few minutes.</p>
        {#if hosted}
            <label class="mt-3 block"><input type="checkbox" required bind:checked={accepted} /> I agree to the
                <a href="/terms" class="wf-link" target="_blank" rel="noopener">Hosted Terms</a>.
            </label>
        {/if}
        <div class="mt-4">
            <LibraryPassword {identity} label="Secure my notes" create disabled={needConsent} submit={value => setup('password', value)} />
        </div>
    {:else if imported || !account.existing}
        {@const label = imported ? 'Open library' : 'Create library'}
        {#if imported?.deferred}
            <p class="mb-4">Some notebooks are still on your tablet. Weft will check their history when they sync again.</p>
        {/if}
        {#if imported && account.enrolled}
            <p class="mb-4">Setting up sign-in again replaces your password, passkey and recovery code. Other browsers will need to sign in again.</p>
        {/if}
        {#if code}
            <p>Save this code in your password manager to open your notes in another browser. Keep a separate key file for backups.</p>
            <RecoveryCode {code} />
            <label class="block"><input type="checkbox" bind:checked={saved} /> I’ve saved my recovery code</label>
        {:else}
            <p>Choose a password to encrypt your notes. You’ll need it the first time you open Weft on a new device.</p>
        {/if}
        {#if hosted && !imported}
            <label class="mt-3 block"><input type="checkbox" required bind:checked={accepted} /> I agree to the
                <a href="/terms" class="wf-link" target="_blank" rel="noopener">Hosted Terms</a>.
            </label>
        {/if}
        <div class="mt-4">
            {#if code}
                <button class="wf-library-action wf-library-action--primary" disabled={!saved || needConsent}
                    onclick={() => setup('recovery')}>{label}</button>
            {:else}
                <LibraryPassword {identity} {label} create disabled={needConsent} submit={value => setup('password', value)} />
            {/if}
        </div>
        <div class="mt-5 flex flex-wrap items-center gap-4">
            {#if code}
                <button class="wf-link" onclick={() => { code = error = ''; saved = false }}>Back</button>
            {:else}
                {#if supported}
                    <button class="wf-link" disabled={needConsent} onclick={() => setup('passkey')}>Save passkey</button>
                {/if}
                <button class="wf-link" onclick={() => { code = newCode(); error = '' }}>Use a recovery code</button>
            {/if}
            {#if imported}
                <button class="wf-nav" onclick={() => { imported?.library.close(); imported = undefined; code = error = ''; saved = false }}>Cancel</button>
            {/if}
        </div>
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
            {#if account.password}
                <p class="mb-4">Enter your Weft password to open your notes on this device.</p>
                <LibraryPassword {identity} label="Open library" submit={value => connect('password', value)} />
            {:else}
                <p>{account.passkey && supported ? 'Use your Weft passkey to open your notes in this browser.' : 'Use your recovery code or link this browser from a device that already has your notes.'}</p>
            {/if}
            <div class="mt-5 flex flex-wrap items-center gap-4">
                {#if account.passkey && supported}
                    <button class={account.password ? 'wf-link' : 'wf-library-action wf-library-action--primary'} onclick={() => connect('passkey')}>Use passkey</button>
                {/if}
                {#if account.password && !otherMethods}
                    <button class="wf-link" onclick={() => { otherMethods = true; error = '' }}>Forgot your password?</button>
                {:else}
                    {#if account.recovery}
                        <button class="wf-link" onclick={() => { enter = 'recovery'; error = '' }}>Use a recovery code</button>
                    {/if}
                    <button class="wf-link" onclick={() => { enter = 'link'; error = '' }}>Link this browser</button>
                {/if}
            </div>
        {/if}
    {:else if !settings}
        <p>Finish setting up your existing library in <a class="wf-link" href="/settings">Settings</a>.</p>
    {/if}
    {#if settings && account && !account.upgrading && !imported && !busy}
        {#if account.canRestoreHere}
            <p>This browser has a key for your library. Verify it to set up sign-in again.</p>
            <button class="wf-link mt-2" onclick={() => choose()}>Use this browser’s key</button>
        {/if}
        <details class="mt-6" open={recovering || account.existing && !account.enrolled}>
            <summary class="cursor-pointer">Recover from a file</summary>
            {#if account.existing && !account.enrolled}
                <p class="mt-2">Sign-in needs to be set up again. Your previous password and recovery code won’t work here.</p>
            {/if}
            <label class="mt-3 block">Choose your <code>.weft-key</code> file or a matching tablet profile (<code>tablet.json</code> or <code>updated-tablet.json</code>).
                <input class="mt-2 block" type="file" accept=".weft-key,.json" onchange={event => {
                    const file = event.currentTarget.files?.[0]
                    event.currentTarget.value = ''
                    if (file) void choose(file)
                }} />
            </label>
        </details>
    {/if}
    {#if error}<p role="alert" class="mt-3 text-red">{error}</p>{/if}
</div>
