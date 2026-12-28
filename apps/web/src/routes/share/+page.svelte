<script lang="ts">
    import { syncUpdate } from '../../../../../device/revisions/offline'
    import { onMount } from 'svelte'
    import { goto } from '$app/navigation'
    import { loadNotebookEditor } from '$lib/loadNotebookEditor'
    import { parseInvitation, publicRelay, type Invitation } from '$lib/branches/link'
    import type { Notebook } from '../../../../../device/revisions/client'
    import type { ShareKey } from '../../../../../device/revisions/branches'
    import type SharedNotebook from '$lib/branches/SharedNotebook.svelte'
    import type { GuestRecovery } from '../../../../../device/revisions/guest-recovery'
    import GuestDownloads from '$lib/branches/GuestDownloads.svelte'

    type Session = { book: Notebook; share: ShareKey; startPage?: string; signal: AbortSignal; Editor: typeof SharedNotebook }
    let session = $state.raw<Session>()
    let active: AbortController | undefined
    let editor = $state.raw<ReturnType<typeof SharedNotebook>>()
    let invitation: Invitation | undefined
    let relay = ''
    // Keep the presentation fixed across hash changes after the router
    // removes the query and fragment. The grant still decides access.
    const query = typeof location !== 'undefined' ? new URLSearchParams(location.search) : undefined
    const embed = query?.has('embed') ? query.get('embed') === 'edit' ? 'edit' : 'view' : undefined
    let message = $state('')
    let retry = $state(false)
    let recovery = $state.raw<GuestRecovery>([])

    function forgetCopies() {
        recovery = []
        editor?.forgetCopies()
    }

    function stop() {
        forgetCopies()
        active?.abort()
        active = undefined
        session?.book.close()
        session = undefined
    }

    function failed(reason: 'denied' | 'open' | 'invalid' | 'update' | 'embed', copies?: GuestRecovery) {
        stop()
        if (reason === 'denied' && copies) recovery = copies
        retry = reason === 'open' || reason === 'update'
        if (!retry) invitation = undefined
        message = reason === 'denied' ? 'This link no longer gives access. Ask the owner for a new link.'
            : reason === 'update' ? syncUpdate
            : reason === 'embed' ? 'This link isn’t an embed. Ask the owner for the embed code.'
            : reason === 'invalid' ? 'This link is incomplete. Open the original link from the owner.'
            : 'Couldn’t open this notebook. Check your connection and try again.'
    }

    async function open() {
        const request = invitation
        if (!request) return failed('invalid')
        stop()
        const current = active = new AbortController()
        message = ''
        retry = false
        const timeout = setTimeout(() => {
            if (active === current && !session) failed('open')
        }, 30_000)
        try {
            // The address bar has already been scrubbed. Fetch only app code
            // in parallel with verification. No notebook is opened on denial.
            if (embed !== 'view') void loadNotebookEditor().catch(() => {})
            const shell = import('$lib/branches/SharedNotebook.svelte')
            const access = import('../../../../../device/revisions/client')
            const [client, { default: Editor }] = await Promise.all([access, shell])
            current.signal.throwIfAborted()
            const { book, share } = await client.Notebook.openInvitation(relay, request, current.signal, embed)
            if (active !== current) return book.close()
            session = { book, share, startPage: request.startPage, signal: current.signal, Editor }
        } catch (cause) {
            if (active !== current) return
            const { status, sharing } = cause as { status?: number; sharing?: string }
            if (embed && sharing === 'role') return failed('embed')
            failed(status === 426 ? 'update' : status === 401 || status === 403 || status === 404 ? 'denied' : 'open')
        } finally { clearTimeout(timeout) }
    }

    onMount(() => {
        let live = true
        let navigation = 0
        async function takeLink() {
            forgetCopies()
            // A shallow route change retains the original URL in the
            // history state. Replace the entire location before requesting
            // access, including when the fragment is invalid.
            const turn = ++navigation
            const fragment = location.hash
            if (location.search || fragment) {
                try { await goto('/share', { replaceState: true, noScroll: true, keepFocus: true }) }
                catch { if (live && turn === navigation) failed('invalid'); return }
            }
            if (!live || turn !== navigation) return
            try {
                await editor?.save()
            } catch {
                message = 'Couldn’t save your edits. Keep this tab open and open the other link in a new tab.'
                return
            }
            if (!live || turn !== navigation) return
            invitation = parseInvitation(fragment)
            if (!invitation) return failed('invalid')
            if (embed && invitation.startPage) return failed('embed')
            try { relay = publicRelay(fragment) } catch { return failed('invalid') }
            await open()
        }
        // The router installs its root after this first mount callback.
        queueMicrotask(() => { if (live) void takeLink() })
        // Back/forward cache can keep the route mounted after leaving.
        window.addEventListener('pagehide', forgetCopies)
        window.addEventListener('hashchange', takeLink)
        return () => {
            live = false
            window.removeEventListener('pagehide', forgetCopies)
            window.removeEventListener('hashchange', takeLink)
            stop()
            invitation = undefined
        }
    })
</script>

<svelte:head>
    <meta name="referrer" content="no-referrer" />
    <meta name="robots" content="noindex,nofollow" />
</svelte:head>

{#if session}
    {#key session}
        <session.Editor bind:this={editor} book={session.book} share={session.share} {embed}
            startPage={session.startPage} signal={session.signal} {failed} />
    {/key}
    {#if message}<p class="fixed top-16 left-3 z-[999] bg-gray-0 p-3" role="alert">{message}</p>{/if}
{:else}
    <main class="grid min-h-dvh place-items-center p-6">
        <div class="max-w-sm">
            <h1 class="mb-3 text-lg font-semibold text-gray-f">Shared notebook</h1>
            {#if message}
                <p role="alert">{message}</p>
                <GuestDownloads {recovery} />
                {#if retry}<button class="wf-dialog-button mt-4" onclick={open}>Try again</button>{/if}
            {:else}
                <p role="status">Opening this notebook…</p>
            {/if}
        </div>
    </main>
{/if}
