<script lang="ts">
    import type { Snippet } from 'svelte'
    import { page } from '$app/state'
    import { signIn } from '$lib/auth'
    import { browser } from '$app/environment'
    import { connection, isSelfHosted, setCloudUrl } from '$lib/settings'

    function resetServer() {
        if (!confirm('Save your changes and close other Weft tabs first. Switch this browser to the default server? Your notes stay on their current server.')) return
        setCloudUrl('')
        location.replace('/library')
    }

    let { ready = true, showSignIn = false, libraryAccount }: { ready?: boolean; showSignIn?: boolean; libraryAccount?: Snippet } = $props()
</script>

<header class="wf-topbar">
    <a href="/" class="wf-wordmark select-none">
        <img src="/weft.svg" alt="weft" width="38" height="38" />
    </a>
    <nav class="wf-topnav" aria-label={libraryAccount ? 'Library account' : undefined}>
        {#if libraryAccount}
            {@render libraryAccount()}
        {:else}
            <a href="/docs" class="wf-nav">Docs</a>
            <a href="/install" class="wf-nav">Setup</a>
            <a href="/settings/keys" class="wf-nav">Access</a>
            {#if showSignIn}
                <button type="button" class="wf-nav cursor-pointer" onclick={() => void signIn()}>Sign in</button>
            {:else if ready && page.url.pathname !== '/library'}
                <a href="/library" class="wf-link">Open notes</a>
            {/if}
        {/if}
    </nav>
</header>

{#if browser && isSelfHosted() && ['/login', '/library', '/settings', '/settings/keys'].includes(page.url.pathname)}
    <p class="my-3 text-sm text-gray-7 wrap-anywhere">
        {#if page.url.pathname !== '/login'}Custom server {connection().cloudUrl}{/if}
        <button type="button" class="wf-link ml-2" onclick={resetServer}>Use default server</button>
    </p>
{/if}
