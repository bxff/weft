<script lang="ts">
    import { onMount } from 'svelte'
    import { onNavigate, replaceState } from '$app/navigation'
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

    onMount(registerNotebookWorker)
    onMount(() => {
        if (settings) return
        const target = location.hash === '#resume' ? resumedPlace() : legacyPlace(new URL(location.href))
        if (target !== undefined) replaceState('/library' + target, {})
    })

    let view = $state.raw<ReturnType<typeof EncryptedAccess>>()
    let leaving = $state<'saving' | 'failed'>()
    let incoming: Access | undefined
    let generation = $state(0)

    // Keep ordinary navigation inside this account. A different profile or
    // an unfinished setup follows the same path as opening the URL directly.
    onNavigate(({ to }) => {
        if (!view || !to || !['/settings', '/library'].includes(to.url.pathname)) return
        const next = to.url.pathname === '/settings'
        if (next === settings) return
        const current = view
        const reuse = current.switchSection(next, () => { if (view === current) generation++ })
        return () => {
            if (view !== current) return
            if (reuse) reuse()
            else generation++
        }
    })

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
        <main class:wf-content-column={!access} hidden={!!leaving} inert={!!leaving}>
            {#if access}
                {#key access.signal}
                    {#key generation}<EncryptedAccess bind:this={view} {access} {settings} />{/key}
                {/key}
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
