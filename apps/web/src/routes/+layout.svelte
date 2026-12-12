<script lang="ts">
    import '../app.css'
    import { onMount } from 'svelte'
    import { browser } from '$app/environment'
    import { page } from '$app/state'
    import { encryptedSite } from '$lib/settings'
    let { children } = $props()
    const encryptedOnly = browser && encryptedSite()
    const lightSite = $derived(/^\/(?:settings|login|install|join|docs|privacy|terms)(?:\/|$)/.test(page.url.pathname))

    // The static shell has a fallback title. Update it on every client-side route change.
    $effect(() => {
        const route = page.route.id
        const title = route === '/docs/[...slug]' ? page.data.title :
            route === '/settings' ? 'Settings' : route === '/settings/keys' ? 'Access' : undefined
        document.title = title ? `${title} · weft` : 'weft'
    })

    onMount(() => {
        // Pending offline edits are the one client-side thing that isn't a
        // refetchable cache: ask the browser not to evict storage under disk
        // pressure. Denial just leaves best-effort behavior.
        void (async () => {
            try {
                await navigator.storage?.persist?.()
            } catch {
                // unsupported or denied: fine
            }
        })()
    })

    // Only the library and ordinary editor use the replica cache.
    let swept = false
    $effect(() => {
        if (encryptedOnly || swept || !/^\/(?:library|app)(?:\/|$)/.test(page.url.pathname)) return
        swept = true
        void import('$lib/replicaSweep').then(m => m.sweepReplicas())
    })
</script>

{#if encryptedOnly && page.route.id === '/library'}
    {#await import('$lib/components/EncryptedLibrary.svelte') then module}
        <module.default />
    {/await}
{:else if lightSite}
    <div class="wf-light-site min-h-screen">
        {@render children()}
    </div>
{:else}
    {@render children()}
{/if}
