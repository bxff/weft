<script lang="ts">
    import { onMount } from 'svelte'
    import type { Access } from '$lib/keys'
    import { signOut } from '$lib/auth'
    import LibraryPassword from './LibraryPassword.svelte'
    import LocalTimings from './LocalTimings.svelte'
    import AccountDevices from './AccountDevices.svelte'
    import CreemBilling from './CreemBilling.svelte'
    import RecoveryCode from './RecoveryCode.svelte'
    import { type LibraryAccess, type StorageUsage, newCode, newPassword, passkey, supportsPasskeys } from '$lib/library-access'

    let { account, access, identity, busy, pair, manage, storage, onPlan }: {
        account: LibraryAccess
        access: Access
        identity: string | null
        busy: boolean
        pair: () => void
        manage: () => void
        storage: () => void
        onPlan: (free: boolean, usage: StorageUsage) => void
    } = $props()
    type Choice = 'password' | 'passkey' | 'recovery' | 'link' | 'forget'
    let working = $state(false)
    let message = $state('')
    let code = $state('')
    let saving = $state(false)
    const supported = $derived(supportsPasskeys())
    let editing = $state(false)
    let hasPassword = $derived(account.password)
    let hasPasskey = $derived(account.passkey)
    let hasRecovery = $derived(account.recovery)
    const disabled = $derived(working || busy)

    onMount(() => {
        if (location.hash === '#tablet') document.getElementById('tablet')?.scrollIntoView({ block: 'center' })
    })

    async function update(choice: Choice, password = '') {
        if (disabled) return
        if (choice === 'recovery' && !saving) {
            code = newCode()
            saving = true
            message = 'Save this code in your password manager. When you confirm, it replaces any previous recovery code.'
            return
        }
        if (choice === 'passkey' && hasPasskey && !confirm('Replace your Weft passkey? You’ll need the new passkey on other devices.')) return
        if (choice === 'forget' && !confirm('Sign out and forget this browser? You’ll need to open your notes again next time.')) return
        working = true
        const session = access
        if (!saving) message = code = ''
        try {
            if (choice === 'forget') {
                try { await account.forget() }
                finally {
                    if (session.current()) {
                        await signOut()
                        location.replace('/library')
                    }
                }
                return
            }
            if (choice === 'password') {
                await account.add(choice, await newPassword(password, session.signal))
                hasPassword = true
                editing = false
                message = 'Password saved. Other devices stay signed in.'
            } else if (choice === 'passkey') {
                await account.add(choice, await passkey(access, identity || 'Weft'))
                hasPasskey = true
                message = 'Passkey saved.'
            } else {
                const value = saving ? code : newCode()
                await account.add(choice, value)
                if (!session.signedIn()) return
                if (choice === 'link') {
                    code = value
                    message = 'On the new device, sign in and choose Link this browser. Enter this code within 10 minutes.'
                } else {
                    hasRecovery = true
                    saving = false
                    code = ''
                    message = 'Recovery code saved.'
                }
            }
        } catch (cause) {
            if ((cause as { status?: number })?.status === 409) {
                message = 'Sign-in settings changed on another device. Reload Settings and try again.'
                saving = false
                code = ''
                return
            }
            message = choice === 'passkey' ? 'Couldn’t save this passkey. Try another passkey provider.'
                : 'Couldn’t confirm the change. Check your connection and try again.'
        } finally { working = false }
    }
</script>

<div class="wf-settings text-gray-7">
    <section>
        <h2>Account</h2>
        {#if identity}<p class="wf-account-identity">{identity}</p>{/if}
        <button class="wf-link" {disabled} onclick={storage}>Storage &amp; sync</button>
    </section>
    {#if access.scope.clerkAccount}<CreemBilling {access} {onPlan} />{/if}
    <section id="tablet">
        <h2>Your tablet</h2>
        <p>For a new or reset tablet, run the USB installer and open its link on this computer. Use Add tablet if you need a private setup file instead.</p>
        <button class="wf-link" {disabled} onclick={pair}>Add tablet</button>
        <a class="wf-link ml-4" href="/install">Setup guide</a>
    </section>
    <section>
        <h2>Sign-in and recovery</h2>
        {#if editing}
            <p>You’ll use this password to open your notes on new devices. Other devices stay signed in.</p>
            <LibraryPassword {identity} create label="Save password" {disabled} submit={value => update('password', value)} />
            <button class="wf-nav mt-4" {disabled} onclick={() => { editing = false; message = '' }}>Cancel</button>
        {:else if !code}
            <p>{hasPassword ? 'Use your Weft password to open your notes on a new device.' : 'Set a Weft password to open your notes on a new device.'} Keep a recovery code in case you forget it.</p>
            <div class="flex flex-wrap gap-x-5 gap-y-3">
                <button class="wf-link" {disabled} onclick={() => { editing = true; message = '' }}>{hasPassword ? 'Change password' : 'Set password'}</button>
                {#if supported}
                    <button class="wf-link" {disabled} onclick={() => update('passkey')}>{hasPasskey ? 'Replace passkey' : 'Save passkey'}</button>
                {/if}
                <button class="wf-link" {disabled} onclick={() => update('recovery')}>{hasRecovery ? 'Replace recovery code' : 'Get recovery code'}</button>
                <button class="wf-link" {disabled} onclick={() => update('link')}>Link another browser</button>
            </div>
        {/if}
        {#if !code && !editing}
            <p class="mt-4">Keep a key file or tablet profile for recovery after a server restore.
                <button class="wf-link" {disabled} onclick={manage}>Advanced recovery</button>
            </p>
        {/if}
        {#if message}
            <p class="mt-4 max-w-md" role="status">{message}</p>
            {#if code}
                <RecoveryCode {code} />
                {#if saving}
                    <button class="wf-link mr-4" {disabled} onclick={() => update('recovery')}>I’ve saved my recovery code</button>
                {/if}
                <button class="wf-nav" {disabled} onclick={() => { code = message = ''; saving = false }}>{saving ? 'Cancel' : 'Done'}</button>
            {/if}
        {/if}
    </section>
    <section>
        <h2>This browser</h2>
        <p>Your recent notes are available offline while you’re signed in. Sign out on shared computers.</p>
        <button class="wf-link" {disabled} onclick={() => update('forget')}>Forget this browser</button>
    </section>
    <LocalTimings {access} epoch={account.timingEpoch} />
    <AccountDevices {access} {account} {disabled} {manage} />
</div>
