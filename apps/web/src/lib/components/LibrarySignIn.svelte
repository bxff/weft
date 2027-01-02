<script lang="ts">
    import { syncUpdate } from '../../../../../device/revisions/offline'
    import { onMount } from 'svelte'
    import AccountDevices from './AccountDevices.svelte'
    import CreemBilling from './CreemBilling.svelte'
    import { clerkEnabled, guardedAccountEmail } from '$lib/auth'
    import { place, selfHostSignIn } from '$lib/library-link'
    import { openLibraryWithDeadline, type ReplayProgress } from '$lib/open-deadline'
    import type { Access } from '$lib/keys'
    import { browserTimings } from '$lib/local-timing'
    import LibraryPassword from './LibraryPassword.svelte'
    import RecoveryCode from './RecoveryCode.svelte'
    import RotationProgress from './RotationProgress.svelte'
    import { LibraryAccess, newCode, codeKey, newPassword, passkey, supportsPasskeys } from '$lib/library-access'
    import type { ImportProgress } from '../../../../../device/revisions/convert'
    import type { openBrowser, Library, TransferProgress } from '../../../../../device/revisions/client'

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

    let progress = $state.raw<TransferProgress>()
    let conversion = $state.raw<ImportProgress>()
    let completed = $state.raw<Library>()
    let checking = $state(false)
    let statusUnknown = $state(false)

    function recoveryError(cause: unknown) {
        if (cause instanceof Error && (cause.name === 'PreviousEdits' || cause.name === 'ImportFailure')) return cause.message
        if (!conversion) return
        const { name, status, capacity } = cause as { name?: string; status?: number; capacity?: boolean }
        if (name === 'QuotaExceededError') return 'This browser ran out of space. Free up disk space and resume the import.'
        if (name === 'TimeoutError') return 'The import stopped making progress. Keep this browser’s site data and try again.'
        if (status === 426) return syncUpdate
        if (status === 401 || status === 403) return 'Sign in again to continue with this account.'
        if (status === 423) return 'Sync the missing notebooks on your tablet and resume the import.'
        if (capacity) return 'This Weft server is at capacity. Resume the import later.'
        if (status === 507) return 'Your library is out of storage. Free up space in Weft and resume the import.'
        if (status === 409 || status === 412) return 'Your library changed during import. Resume to check the latest version.'
        return 'Keep this browser’s site data. Check your connection and resume the import.'
    }

    async function report(next: TransferProgress) {
        await account!.saveProgress(next)
        progress = next
    }

    async function finish(library: Library) {
        try {
            await account!.saveProgress()
            completed = library
        } catch (cause) { library.close(); throw cause }
    }

    async function reopen(file: string) {
        const pending = !!progress?.receipt && progress.receipt.revision === JSON.parse(file).revision
        checking = pending
        const opened = await recover(file, pending, !settings && !pending)
        if (!pending || !progress || 'book' in opened) return show(opened)
        try {
            await opened.verifyRotation(progress, report)
            await account!.confirm(file)
        } catch (cause) { opened.close(); throw cause }
        await finish(opened)
    }

    function show(opened: Opened) {
        if (access.current()) ready(opened, account!)
        else if ('book' in opened) opened.book.close()
        else opened.close()
    }

    async function recover(file: string, online = false, cached = false) {
        const { scope, token } = access
        const mode = access.localOnly || !navigator.onLine ? 'local' : online ? 'online' : 'prefer-online'
        const stop = new AbortController()
        const lifetime = AbortSignal.any([journal, stop.signal])
        const signal = AbortSignal.any([access.signal, lifetime])
        const load = async (keepAlive: () => void, replayProgress: ReplayProgress) => {
            const { openBrowser } = await client()
            signal.throwIfAborted()
            const { generation, convert } = account!
            conversion = convert ? { phase: 'checking', checked: 0, total: 0 } : undefined
            const open = (source: typeof mode) => openBrowser(file, scope.relay, token, lifetime, scope.key, source,
                undefined, { generation, convert, replayProgress, progress: next => {
                    if (signal.aborted || !access.current()) return
                    if (conversion?.phase !== next.phase || conversion.checked < next.checked ||
                        (conversion.deferred ?? 0) < (next.deferred ?? 0)) keepAlive()
                    conversion = next
                } })
            // A known deep link can use the same verified local directory as
            // the grid. Fetch first if the link points at a newer notebook.
            const local = async () => {
                const saved = await open('local')
                const link = place(location.hash)
                if (!link || 'book' in saved || link.id === 'trash' ||
                    saved.list().some(item => item.document === link.id && !item.excluded && !item.availability)) return saved
                saved.close()
                throw Error('Link needs a directory refresh')
            }
            const opened = cached && !convert && mode === 'prefer-online' ? await local().catch(() => {
                signal.throwIfAborted()
                return open(mode)
            }) : await open(mode)
            try {
                signal.throwIfAborted()
                if (!online && !('book' in opened)) await account!.remember()
                signal.throwIfAborted()
                conversion = undefined
                return opened
            } catch (cause) {
                if ('book' in opened) opened.book.close()
                else opened.close()
                throw cause
            }
        }
        return openLibraryWithDeadline(stop, signal, load)
    }

    // Svelte teardown can see the previous reactive value of imported
    // when ready() unmounts this form in the same update.
    let handedOff = false
    onMount(() => {
        // Load the journal while the account lookup is in flight.
        void client().catch(() => {})
        void resume(recovering)
        return () => { completed?.close(); if (!handedOff) imported?.library.close() }
    })

    async function resume(manual = false) {
        busy = true
        checking = false
        conversion = undefined
        error = ''
        let stage = 'account'
        try {
            account = await LibraryAccess.load(access, !settings)
            browserTimings(access, account.timingEpoch)
            statusUnknown = false
            if (manual) return
            stage = 'browser'
            progress = await account.transferProgress()
            const file = await account.saved()
            stage = 'directory'
            if (file) await reopen(file)
        } catch (cause) {
            // A restored relay rejects old sessions. Signing out here would erase the local key.
            if ((cause as { status?: number })?.status === 401 && access.current() && !clerkEnabled())
                return selfHostSignIn(settings)
            statusUnknown = stage === 'account'
            const { name, status } = cause as { name?: string; status?: number }
            error = recoveryError(cause) ?? (name === 'QuotaExceededError' ? 'This browser ran out of space. Free up disk space and try again.'
                : status === 426 ? syncUpdate
                : status === 401 || status === 403 ? 'Sign in again to continue with this account.'
                : statusUnknown ? 'Couldn’t check your sign-in settings. Check your connection and try again.'
                : stage === 'browser' ? 'Couldn’t read the saved key in this browser. Keep your site data and try again.'
                : checking ? 'Your key has changed. Resume to finish verifying your notebooks.'
                : 'Couldn’t verify the library directory. Try again without clearing your browser data.')
            if (status && status !== 426 && !conversion) error += ' (HTTP ' + status + ')'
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
            if (account.transferring) {
                if (method !== 'password') throw Error('Set a password to finish setup')
                checking = false
                const { file, ticket } = await account.transfer()
                const previous = await recover(file, true)
                if ('book' in previous) { previous.book.close(); throw Error('Expected a library') }
                try {
                    const rotation = await previous.prepareRotation(async updated => ({
                        ...await account!.prepare(updated, method, key), ticket,
                    }), { prior: progress, report })
                    checking = true
                    const result = await rotation.activate(rotation.keyFile, updated => account!.confirm(updated))
                    return await finish(result)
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
            const recovery = recoveryError(cause)
            if (recovery) {
                error = recovery
                checking = false
                return
            }
            const { status, capacity } = cause as { status?: number; capacity?: boolean }
            error = (cause as Error).name === 'QuotaExceededError' ? 'This browser ran out of space. Free up disk space and resume setup.'
                : status === 426 ? syncUpdate
                : !prepared ? method === 'passkey' ? 'Couldn’t save a passkey. Try again or use a recovery code.'
                : 'Couldn’t set up encryption in this browser. Try again.'
                : account.transferring && status === 403 ? 'Sign out and sign back in to confirm this transfer.'
                : account.transferring && status === 413 ? 'This library exceeds the transfer size limit. Your notes are safe. Contact support to finish setup.'
                : account.transferring && status === 507 ? 'There isn’t enough space to finish setup. Your existing notes are safe.'
                : account.transferring ? 'Transfer paused. Try again here to resume.'
                : capacity ? 'This Weft server is at capacity. Try again later.'
                : status === 507 ? 'There isn’t enough storage to create a library.'
                : 'Couldn’t confirm setup. Check your connection and try again.'
            checking = false
            // The relay might have saved the library before the connection dropped.
            if (prepared && (!status || status === 409 || status >= 500 && status !== 507) && access.signedIn()) {
                imported?.library.close()
                imported = undefined
                code = ''
                saved = false
                const previous = error
                await resume()
                if (!completed && !error && !account?.enrolled) error = previous
            }
        } finally { busy = false }
    }

    async function connect(method: 'password' | 'passkey' | 'recovery' | 'link', value = input) {
        if (!account || busy) return
        busy = true
        error = ''
        try {
            const key = method === 'passkey' ? (await passkey(access, undefined, account.credential)).key : value
            await reopen(await account.connect(method, key))
        } catch (cause) {
            error = recoveryError(cause) ?? ((cause as { status?: number })?.status === 426 ? syncUpdate
                : account?.recognized ? 'Couldn’t open your library. Check your connection and try again.'
                : method === 'passkey' ? 'Couldn’t use that passkey. Try again or use a code.'
                : method === 'password' ? 'Couldn’t open your library. Check your Weft password and try again.'
                : 'Couldn’t open your library. Check the code and try again.')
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
            error = recoveryError(cause) ?? ((cause as { status?: number })?.status === 426 ? syncUpdate
                : (cause as { status?: number }).status === 423 ? 'Sync the missing notebooks on your tablet and try again.'
                : 'Couldn’t verify this key with the current account.')
        }
        finally { busy = false }
    }
</script>

<div class="max-w-md text-sm leading-relaxed text-gray-7">
    {#if completed}
        <h2 class="mb-2 text-lg font-semibold">Your library is ready</h2>
        <p role="status">Verified {progress?.total} {progress?.total === 1 ? 'notebook' : 'notebooks'} with your new key.</p>
        <button class="mt-4 wf-library-action wf-library-action--primary" onclick={() => {
            const opened = completed!
            completed = undefined
            show(opened)
        }}>Open library</button>
    {:else if statusUnknown && !busy}
        <button class="wf-link" onclick={() => resume(recovering)}>Try again</button>
    {:else if conversion && (busy || account?.recognized && !recovering)}
        <h2 class="mb-2 font-sans text-base font-normal">{!busy ? 'Import paused'
            : conversion.phase === 'checking' ? 'Checking your saved notes'
            : conversion.phase === 'sending' ? 'Importing your encrypted notes' : 'Opening your library'}</h2>
        {#if conversion.total > 0}
            <p class="font-sans font-normal" role="status">{conversion.checked} of {conversion.total} {conversion.total === 1 ? 'notebook' : 'notebooks'} verified</p>
            <progress class="my-3 block h-1.5 w-full accent-[var(--blue)]" aria-label="Import progress"
                max={conversion.total} value={conversion.checked}></progress>
            {#if conversion.deferred}
                <p role="status">{conversion.deferred} {conversion.deferred === 1 ? 'notebook is' : 'notebooks are'} waiting for tablet sync. Weft will check them when they return.</p>
            {/if}
        {/if}
        {#if !busy}
            <button class="wf-link" onclick={() => resume()}>Resume import</button>
        {/if}
    {:else if progress && (checking || busy && account?.transferring)}
        <h2 class="mb-2 text-lg font-semibold">{!busy ? 'Verification paused' : checking ? 'Verifying your encrypted library' : 'Securing your notebooks'}</h2>
        <RotationProgress {progress} verifying={checking} />
        {#if busy}
            {#if checking}<p>Weft is checking that each notebook opens with your new key.</p>{/if}
        {:else}
            <button class="wf-library-action wf-library-action--primary" onclick={() => resume()}>Resume verification</button>
        {/if}
    {:else if busy}
        <p role="status">Opening your library…</p>
    {:else if !account || account.recognized && error && !imported && !recovering}
        <button class="wf-link" onclick={() => resume(recovering)}>Try again</button>
    {:else if access.localOnly || !navigator.onLine}
        {#if !access.localOnly}
            <p>Reconnect to Weft to set up this browser.</p>
            <button class="wf-link" onclick={() => location.reload()}>Reconnect</button>
        {/if}
    {:else if account.transferring}
        <p class="mb-4">Set a password to open your existing notebooks. Weft will check each one before finishing setup.</p>
        {#if hosted}
            <label class="mb-3 block"><input type="checkbox" required bind:checked={accepted} /> I agree to the
                <a href="/terms" class="wf-link" target="_blank" rel="noopener">Hosted Terms</a>.
            </label>
        {/if}
        <LibraryPassword {identity} label={progress ? 'Resume setup' : 'Set password'} create disabled={needConsent} submit={value => setup('password', value)} />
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
    {#if settings && account && !account.transferring && !imported && !busy && !completed}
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

{#if settings && !busy && !imported && !completed && !access.localOnly}
    <div class="wf-settings mt-6 text-gray-7">
        {#if access.scope.clerkAccount}
            {@const email = guardedAccountEmail(access.scope)}
            {#if email}<section><h2>Account</h2><p class="wf-account-identity">{email}</p></section>{/if}
            {#if account}<CreemBilling {access} />{/if}
        {/if}
        <AccountDevices {access} {account} />
    </div>
{/if}
