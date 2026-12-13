<script lang="ts">
    import { onMount, type Snippet } from 'svelte'
    import { docsUrl, encryptedSite } from '$lib/settings'
    import { currentUserLabel, clerkEnabled, signIn } from '$lib/auth'

    let { signInReturnPath, libraryAccount }: { signInReturnPath?: string; libraryAccount?: Snippet } = $props()

    let userLabel = $state<string | null>(null)
    let encryptedOnly = $state(false)
    let ready = $state(false)

    onMount(() => {
        encryptedOnly = encryptedSite()
        if (libraryAccount) return
        if (clerkEnabled()) {
            void currentUserLabel()
                .then((l) => (userLabel = l), () => (userLabel = null))
                .finally(() => (ready = true))
        } else {
            ready = true
        }
    })

    const showSignIn = $derived(ready && clerkEnabled() && !userLabel)
</script>

<header class="wf-topbar">
    <a href="/" class="wf-wordmark select-none">weft</a>
    <nav class="wf-topnav" aria-label={libraryAccount ? 'Library account' : undefined}>
        {#if libraryAccount}
            {@render libraryAccount()}
        {:else if encryptedOnly}
            <a href="/docs" class="wf-nav">Docs</a>
            <a href="/install" class="wf-nav">Setup</a>
            <a href="/settings/keys" class="wf-nav">Access</a>
        {:else}
            <a href={docsUrl()} class="wf-nav">Docs</a>
            <a href="/install" class="wf-nav">Setup</a>
            <a href="/settings" class="wf-nav">Settings</a>
            {#if userLabel}
                <a href="/library" class="wf-link">Open notes</a>
            {:else if showSignIn}
                <button type="button" class="wf-nav cursor-pointer" onclick={() => void signIn(signInReturnPath)}>Sign in</button>
            {:else if ready}
                <a href="/library" class="wf-link">Open notes</a>
            {/if}
        {/if}
    </nav>
</header>
