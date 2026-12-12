<script lang="ts">
    import { onMount } from 'svelte'
    import { watchAccess, type Access } from '$lib/keys'
    import SiteHeader from './SiteHeader.svelte'
    import EncryptedAccess from './EncryptedAccess.svelte'

    let access = $state.raw<Access>()

    onMount(() => watchAccess(next => {
        access = next
        if (!next) location.replace('/login')
    }))
</script>

<div class="wf-library min-h-screen">
    <div class="mx-auto max-w-[1280px] p-4">
        <SiteHeader />
        <main>
            {#if access}
                {#key access}<EncryptedAccess {access} />{/key}
            {/if}
        </main>
    </div>
</div>
