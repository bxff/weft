<script lang="ts">
    import '../app.css'
    import '../native-font-profile.generated.css'
    import { page } from '$app/state'
    let { children } = $props()
    const lightSite = $derived(/^\/(?:share|settings\/keys|login|install|join|docs|blog|privacy|terms)(?:\/|$)/.test(page.url.pathname))
    const title = $derived(page.data.title ?? (page.url.pathname.startsWith('/settings') ? 'Settings' : ''))
</script>

<svelte:head>
    <title>{title ? `${title} · weft` : 'weft'}</title>
</svelte:head>

{#if lightSite}
    <div class="wf-light-site min-h-screen">
        {@render children()}
    </div>
{:else}
    {@render children()}
{/if}
