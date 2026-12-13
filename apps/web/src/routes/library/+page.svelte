<script lang="ts">
    import { onMount } from 'svelte'
    import { clerkEnabled, signIn } from '$lib/auth'
    import { watchAccess, type Access } from '$lib/keys'
    import SiteHeader from '$lib/components/SiteHeader.svelte'
    import EncryptedAccess from '$lib/components/EncryptedAccess.svelte'
    import { registerNotebookWorker } from '$lib/notebook-offline'

    let access = $state.raw<Access>()
    let ready = $state(false)

    onMount(registerNotebookWorker)
    onMount(() => watchAccess(next => {
        access = next
        ready = true
        if (!next && !clerkEnabled()) location.replace('/login')
    }))
</script>

<div class="wf-library min-h-screen">
    <div class="mx-auto max-w-[1280px] p-4">
        <SiteHeader />
        <main>
            {#if access}
                {#key access}<EncryptedAccess {access} />{/key}
            {:else if ready && clerkEnabled()}
                <h1 class="wf-page-title mt-6 mb-4">Sign in to see your notebooks</h1>
                <button class="wf-link" onclick={() => void signIn('/library')}>Sign in</button>
            {/if}
        </main>
    </div>
</div>
