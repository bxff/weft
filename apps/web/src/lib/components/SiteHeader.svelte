<script lang="ts">
    import type { Snippet } from 'svelte'
    import { page } from '$app/state'
    import { signIn } from '$lib/auth'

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
            {:else if ready && page.route.id !== '/library'}
                <a href="/library" class="wf-link">Open notes</a>
            {/if}
        {/if}
    </nav>
</header>
