<script lang="ts">
    import { onMount } from 'svelte'
    import { replaceState } from '$app/navigation'
    import { legacyPlace, resumedPlace, selfHostSignIn, signInPath } from '$lib/library-link'
    import { clerkEnabled, signIn } from '$lib/auth'
    import { watchAccess, type Access } from '$lib/keys'
    import SiteHeader from '$lib/components/SiteHeader.svelte'
    import EncryptedAccess from '$lib/components/EncryptedAccess.svelte'
    import { registerNotebookWorker } from '$lib/notebook-offline'

    let { settings = false }: { settings?: boolean } = $props()
    let access = $state.raw<Access>()
    let ready = $state(false)
    let reconnect = $state(false)

    let updateWaiting = $state(false)
    onMount(() => registerNotebookWorker(waiting => updateWaiting = waiting))
    onMount(() => {
        if (settings) return
        const url = new URL(location.href)
        const hash = url.hash === '#resume' ? resumedPlace() : legacyPlace(url)
        if (hash !== undefined) queueMicrotask(() => replaceState('/library' + hash, {}))
    })
    let view = $state.raw<ReturnType<typeof EncryptedAccess>>()
    let leaving = $state<'saving' | 'failed'>()
    let incoming: Access | undefined

    // Hide the outgoing account before waiting for IndexedDB. If another
    // account change arrives meanwhile, only the last selection can open.
    async function select(next?: Access) {
        incoming = next
        if (leaving === 'saving') return
        if (access?.signal.aborted) {
            leaving = 'saving'
            try { await view?.finishEditing() }
            catch { leaving = 'failed'; return }
            leaving = undefined
            next = incoming
        }
        if (!next && (!navigator.onLine || access?.localOnly)) reconnect = true
        else if (!next && !clerkEnabled()) {
            if (access) location.replace('/login')
            else selfHostSignIn(settings)
        }
        access = next
        ready = true
    }
    onMount(() => watchAccess(select, { library: true }))
</script>

<div class="wf-library min-h-screen">
    <div class="mx-auto max-w-[1280px] p-4">
        {#if !access}<SiteHeader />{/if}
        {#if leaving === 'failed'}
            <p role="alert">Couldn’t save the last edit in this browser. Keep this tab open and try again.</p>
            <button class="wf-link" onclick={() => select(incoming)}>Retry save</button>
        {/if}
        <main class:updating={updateWaiting && !leaving} hidden={!!leaving} inert={!!leaving}>
            {#if updateWaiting}
                <p role="status" class="mb-3 text-sm text-gray-7">Offline update ready. Save your edits, then close all Weft tabs and reopen Weft before going offline.</p>
            {/if}
            {#if access}
                {#key access.signal}<EncryptedAccess bind:this={view} {access} {settings} />{/key}
            {:else if ready && reconnect}
                <p class="text-gray-7 mt-6">Sign in to open your library.</p>
                <button class="wf-link" onclick={() => location.reload()}>Reconnect</button>
            {:else if ready && clerkEnabled()}
                <h1 class="wf-page-title mt-6 mb-4">Sign in to see your notebooks</h1>
                <button class="wf-link" onclick={() => void signIn(settings ? '/settings' : signInPath())}>Sign in</button>
            {/if}
        </main>
    </div>
</div>

<style>
    main.updating:has(:global(.wf-notebook.fixed)) {
        position: fixed;
        inset: 0;
        display: flex;
        flex-direction: column;
    }
    main.updating:has(:global(.wf-notebook.fixed)) > p {
        margin: 0;
        padding: 4px 12px;
    }
    /* Keep the fixed canvas and its controls below the notice, even when it wraps. */
    main.updating :global(.wf-notebook.fixed) {
        position: relative;
        flex: 1;
        contain: layout;
    }
</style>
