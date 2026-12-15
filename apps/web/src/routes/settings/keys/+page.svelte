<script lang="ts">
    import { onMount } from 'svelte'
    import { guardedAccountEmail, signOut } from '$lib/auth'
    import { LibraryAccess } from '$lib/library-access'
    import AccountDataControls from '$lib/components/AccountDataControls.svelte'
    import CreemBilling from '$lib/components/CreemBilling.svelte'
    import { watchAccess, type Access, type AccessEntry } from '$lib/keys'
    import SiteHeader from '$lib/components/SiteHeader.svelte'
    import SiteFooter from '$lib/components/SiteFooter.svelte'

    let loading = $state(true)
    let error = $state<string | null>(null)
    let access = $state.raw<Access>()

    let devices = $state<AccessEntry[]>([])
    let keys = $state<AccessEntry[]>([])

    let account = $state.raw<LibraryAccess>()
    let initial = $state<File>()
    let newLabel = $state('')
    let creating = $state(false)
    let fresh = $state<{ id: string; key: string } | null>(null)
    let confirming = $state<string | null>(null)
    let copiedId = $state<string | null>(null)

    onMount(() => watchAccess(next => {
        access = next
        account = initial = undefined
        fresh = confirming = copiedId = error = null
        newLabel = ''
        devices = []
        keys = []
        creating = loading = false
        if (next) {
            void refresh()
            void LibraryAccess.load(next).then(value => {
                if (next.current()) account = value
            }).catch(() => {
                if (next.current()) error = 'Couldn’t check library access. Reload to try again.'
            })
        }
    }))

    let refreshing = 0
    async function refresh() {
        const attempt = ++refreshing
        const session = access
        if (!session) return
        try {
            const [tablets, response] = await Promise.all([session.devices(), session.keys()])
            if (!session.current() || attempt !== refreshing) return
            devices = tablets.devices
            keys = response.keys
        } catch (e) {
            if (session.current() && attempt === refreshing) error = String(e instanceof Error ? e.message : e)
        }
    }

    async function create() {
        const session = access
        if (!session || !account || creating || !newLabel.trim()) return
        error = null
        fresh = null
        creating = true
        try {
            const result = await account.createApiKey(newLabel.trim(), initial)
            if (!session.current()) return
            fresh = result
            copiedId = null
            newLabel = ''
        } catch (e) {
            if (session.current()) error = String(e instanceof Error ? e.message : e)
        } finally {
            // The relay may have issued a key even if the reply went missing.
            if (session.current()) await refresh()
            if (session.current()) creating = false
        }
    }

    async function doRevoke(kind: 'device' | 'key', id: string) {
        const session = access
        if (!session) return
        confirming = error = null
        try {
            await session.revoke(kind, id)
            if (!session.current()) return
            if (fresh?.id === id) fresh = null
            await refresh()
        } catch (e) {
            if (session.current()) error = String(e instanceof Error ? e.message : e)
        }
    }

    async function copy(text: string, id: string) {
        try { await navigator.clipboard.writeText(text) }
        catch {
            if (fresh?.key === text) error = 'Couldn’t copy the key. Save it to a file instead.'
            return
        }
        if (fresh?.key !== text) return
        copiedId = id
        setTimeout(() => { if (copiedId === id) copiedId = null }, 1500)
    }

    function downloadKey() {
        if (!fresh || !access?.signedIn()) return
        const link = document.createElement('a')
        link.href = URL.createObjectURL(new Blob([fresh.key], { type: 'application/octet-stream' }))
        link.download = 'weft-api-key'
        link.click()
        setTimeout(() => URL.revokeObjectURL(link.href), 1000)
    }

    const all = $derived(
        [
            ...devices.map((d) => ({ kind: 'device' as const, ...d })),
            ...keys.map((k) => ({ kind: 'key' as const, ...k })),
        ].sort((a, b) => b.createdAt - a.createdAt),
    )

    function fmtUsed(ms: number | null): string {
        if (!ms) return 'never used'
        const days = Math.floor((Date.now() - ms) / 86_400_000)
        if (days === 0) return 'used today'
        if (days === 1) return 'used yesterday'
        return `used ${days}d ago`
    }
</script>

{#snippet row(kind: 'device' | 'key', id: string, label: string, preview: string, used: number | null)}
    <li class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-3">
        <div class="min-w-0 flex-[1_1_12rem] wrap-anywhere">
            <div class="text-gray-f">{label}</div>
            <div class="mt-1">
                {kind === 'device' ? 'Tablet' : 'API key'} · <code>{preview}</code> · {fmtUsed(used)}
            </div>
        </div>
        {#if confirming === id}
            <div class="flex items-center gap-4">
                <button onclick={() => void doRevoke(kind, id)} class="cursor-pointer py-2" style="color: var(--red)" data-testid="revoke-confirm">Confirm revoke</button>
                <button onclick={() => (confirming = null)} class="wf-nav cursor-pointer py-2">Cancel</button>
            </div>
        {:else}
            <button class="wf-link cursor-pointer py-2" onclick={() => (confirming = id)} data-testid={`revoke-${label}`}>Revoke</button>
        {/if}
    </li>
{/snippet}

<div class="wf-library mx-auto grid min-h-screen max-w-[1280px] grid-cols-1 grid-rows-[min-content_auto_min-content] p-4">
    {#if access}
        <SiteHeader>
            {#snippet libraryAccount()}
                <a class="wf-nav" href="/library">Library</a>
                <a class="wf-nav" href="/settings">Settings</a>
                <button class="wf-nav cursor-pointer" onclick={() => void signOut()}>Sign out</button>
            {/snippet}
        </SiteHeader>
    {:else}
        <SiteHeader />
    {/if}

    <main class="wf-content-column text-sm text-gray-7">
        <div class="wf-library-toolbar">
            <h1 class="wf-library-heading">Access</h1>
        </div>

        {#if loading}
            <p>Loading…</p>
        {:else if !access}
            <p class="mb-4">Sign in to manage access.</p>
            <div class="flex flex-wrap gap-4">
                <a href="/library" class="wf-link">Go to sign in →</a>
                <a href="/docs/api" class="wf-link whitespace-nowrap">API reference</a>
            </div>
        {:else}
            {#if error}<p class="mb-4 wrap-anywhere" style="color: var(--red)" role="alert" data-testid="access-error">{error}</p>{/if}
            <div class="wf-settings">
                {#if access.scope.clerkAccount}
                    {#key access}
                        {@const email = guardedAccountEmail(access.scope)}
                        <section>
                            <h2>Account</h2>
                            {#if email}<p class="wf-account-identity">{email}</p>{/if}
                            <AccountDataControls />
                        </section>
                        {#if account && !account.recognized}
                            <CreemBilling {access} />
                        {/if}
                    {/key}
                {/if}
                <section>
                    <h2>Create an API key</h2>
                    <p>
                        A key lets an app read and edit your notes. Only share it with trusted apps.
                        <a href="/docs/api" class="wf-link whitespace-nowrap">API reference</a>
                    </p>
                    {#if account && !account.recognized}
                        <p><a href="/library" class="wf-link">Open your library</a> in this browser to create an API key.</p>
                        {#if !account.enrolled && !account.upgrading}
                            <details class="mt-4">
                                <summary class="cursor-pointer">Import an existing library</summary>
                                <label class="mt-2 block">
                                    Choose the library key from the offline import. The key stays on this computer.
                                    <input class="mt-2 block max-w-full" type="file" onchange={event => initial = event.currentTarget.files?.[0]} />
                                </label>
                            </details>
                        {/if}
                    {/if}
                    {#if account?.recognized || initial}
                        <form onsubmit={event => { event.preventDefault(); void create() }} class="mt-4 flex flex-wrap items-end gap-3">
                            <label class="w-full min-w-0 sm:w-72">API key name
                                <input bind:value={newLabel} data-testid="key-label" class="wf-dialog-input text-gray-b" />
                            </label>
                            <button class="wf-library-action wf-library-action--primary py-[0.45rem]! cursor-pointer disabled:cursor-default disabled:opacity-60"
                                type="submit" disabled={creating || !newLabel.trim()} data-testid="key-create">
                                {creating ? 'Creating…' : 'Create API key'}
                            </button>
                        </form>
                    {/if}
                    {#if fresh}
                        <div class="mt-4 rounded-md border border-gray-3 px-4 pt-1 pb-4">
                            <p class="text-gray-f">Save this key now. It’s only shown once.</p>
                            <code class="block max-h-24 overflow-auto break-all text-xs select-all" data-testid="key-secret">{fresh.key}</code>
                            <div class="mt-3 flex flex-wrap gap-4">
                                <button class="wf-link cursor-pointer" type="button" onclick={() => void copy(fresh!.key, 'fresh')}>{copiedId === 'fresh' ? 'Copied' : 'Copy'}</button>
                                <button class="wf-link cursor-pointer" type="button" onclick={downloadKey}>Save as file</button>
                            </div>
                        </div>
                    {/if}
                </section>
                <section>
                    <h2>Devices and API keys</h2>
                    {#if all.length}
                        <ul class="mt-1 divide-y divide-gray-2">
                            {#each all as r (r.id)}{@render row(r.kind, r.id, r.label, r.preview, r.lastUsedAt)}{/each}
                        </ul>
                    {:else}
                        <p>No devices or keys yet.</p>
                    {/if}
                </section>
            </div>
        {/if}
    </main>

    <SiteFooter />
</div>
