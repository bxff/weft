<script lang="ts">
    import '../app.css'
    import { page } from '$app/state'
    let { children } = $props()
    const lightSite = $derived(/^\/(?:settings\/keys|login|install|join|docs|privacy|terms)(?:\/|$)/.test(page.url.pathname))

    // The static shell has a fallback title. Update it on every client-side route change.
    $effect(() => {
        const route = page.route.id
        const title = route === '/docs/[...slug]' ? page.data.title :
            page.url.pathname === '/settings' ? 'Settings' : route === '/settings/keys' ? 'Access' : undefined
        document.title = title ? `${title} · weft` : 'weft'
    })
</script>

{#if lightSite}
    <div class="wf-light-site min-h-screen">
        {@render children()}
    </div>
{:else}
    {@render children()}
{/if}
