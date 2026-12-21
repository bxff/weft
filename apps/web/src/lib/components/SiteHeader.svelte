<script lang="ts">
    import { page } from '$app/state'
    import { signIn } from '$lib/auth'
    import { browser } from '$app/environment'
    import { connection, isSelfHosted, setCloudUrl } from '$lib/settings'

    function resetServer() {
        if (!confirm('Save your changes and close other Weft tabs first. Switch this browser to the default server? Your notes stay on their current server.')) return
        setCloudUrl('')
        location.replace('/library')
    }

    let { ready = true, showSignIn = false, account }: {
        ready?: boolean
        showSignIn?: boolean
        account?: { identity?: string | null; offline?: boolean; leave?: () => void }
    } = $props()

    const current = (href: string) =>
        page.url.pathname === href ? 'page' : page.url.pathname.startsWith(href + '/') ? 'location' : undefined
</script>

<header class="wf-topbar">
    <a href="/" class="wf-wordmark select-none">
        <img src="/weft.svg" alt="weft" width="38" height="38" />
    </a>
    <nav class="wf-topnav" aria-label={account ? 'Library account' : 'Site'}>
        {#if account}
            {#if account.identity}
                <span class="wf-library-account-label hidden truncate sm:inline" title={account.identity}>{account.identity}</span>
            {/if}
            <a href={page.url.pathname === '/library' ? '/library#' : '/library'} class="wf-nav" aria-current={current('/library')}>Library</a>
        {:else}
            <a href="/docs" class="wf-nav" aria-current={current('/docs')}>Docs</a>
            {#if import.meta.env.PUBLIC_WEFT_HIDE_BLOG !== '1'}
                <a href="/blog" class="wf-nav" aria-current={current('/blog')}>Blog</a>
            {/if}
            <a href="/install" class="wf-nav" aria-current={current('/install')}>Setup</a>
        {/if}
        {#if account?.offline}
            <span aria-disabled="true" title="Connect to change settings">Settings</span>
        {:else}
            <a href="/settings" id="library-settings" class="wf-nav" aria-current={current('/settings')}>Settings</a>
        {/if}
        {#if account?.leave}
            <button type="button" class="wf-nav cursor-pointer" onclick={account.leave}>Sign out</button>
        {:else if !account}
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
