<script lang="ts">
    import { onMount } from 'svelte'
    import { goto } from '$app/navigation'

    onMount(() => { void goto('/settings#devices', { replaceState: true }) })
</script>

<a class="wf-link" href="/settings#devices">Open Settings</a>
