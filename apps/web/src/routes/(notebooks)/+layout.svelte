<script lang="ts">
    import { page } from '$app/state'
    import LibraryHome from '$lib/components/LibraryHome.svelte'

    let { children } = $props()
</script>

<LibraryHome settings={page.url.pathname === '/settings'} />
{@render children()}
