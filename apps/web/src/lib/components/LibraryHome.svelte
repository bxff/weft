<script lang="ts">
    import { onMount } from 'svelte'
    import { clerkEnabled, signIn } from '$lib/auth'
    import { watchAccess, type Access } from '$lib/keys'
    import SiteHeader from '$lib/components/SiteHeader.svelte'
    import EncryptedAccess from '$lib/components/EncryptedAccess.svelte'
    import { registerNotebookWorker } from '$lib/notebook-offline'

    let { settings = false }: { settings?: boolean } = $props()
    let access = $state.raw<Access>()
    let ready = $state(false)
    let reconnect = $state(false)

    onMount(registerNotebookWorker)
    onMount(() => watchAccess(next => {
        if (!next && (!navigator.onLine || access?.localOnly)) reconnect = true
        else if (!next && !clerkEnabled()) location.replace('/login')
        access = next
        ready = true
    }, { library: true }))
</script>

<div class="wf-library min-h-screen">
    <div class="mx-auto max-w-[1280px] p-4">
        {#if !access}<SiteHeader />{/if}
        <main>
            {#if access}
                {#key access.signal}<EncryptedAccess {access} {settings} />{/key}
            {:else if ready && reconnect}
                <p class="text-gray-7 mt-6">Sign in to open your library.</p>
                <button class="wf-link" onclick={() => location.reload()}>Reconnect</button>
            {:else if ready && clerkEnabled()}
                <h1 class="wf-page-title mt-6 mb-4">Sign in to see your notebooks</h1>
                <button class="wf-link" onclick={() => void signIn(settings ? '/settings' : '/library')}>Sign in</button>
            {/if}
        </main>
    </div>
</div>
