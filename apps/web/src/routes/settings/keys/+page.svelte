<script lang="ts">
    import { onMount } from 'svelte'
    import { guardedAccountEmail, signOut } from '$lib/auth'
    import { clerkPublishableKey } from '$lib/settings'
    import { LibraryAccess } from '$lib/library-access'
    import AccountDataControls from '$lib/components/AccountDataControls.svelte'
    import WeftPlusBilling from '$lib/components/WeftPlusBilling.svelte'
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
    <li class="flex items-center justify-between gap-4 py-3.5">
        <div class="min-w-0 [overflow-wrap:anywhere]">
            <div class="text-[14px]" style="color: var(--gray-f)">{label}</div>
            <div class="mt-0.5 text-[11.5px]" style="color: var(--gray-7)">
                {kind === 'device' ? 'device' : 'API key'} · <code>{preview}</code> · {fmtUsed(used)}
            </div>
        </div>
        <div class="flex shrink-0 items-center gap-4 text-[11px] uppercase tracking-wider">
            {#if confirming === id}
                <span class="flex items-center gap-3">
                    <button onclick={() => void doRevoke(kind, id)} class="cursor-pointer" style="color: var(--red)" data-testid="revoke-confirm">Confirm</button>
                    <button onclick={() => (confirming = null)} class="cursor-pointer" style="color: var(--gray-7)">Cancel</button>
                </span>
            {:else}
                <button class="cursor-pointer transition hover:text-[var(--red)]" style="color: var(--gray-7)" onclick={() => (confirming = id)} data-testid={`revoke-${label}`}>Revoke</button>
            {/if}
        </div>
    </li>
{/snippet}

<div class="mx-auto grid min-h-screen max-w-[1280px] grid-rows-[min-content_auto_min-content] gap-4 p-4">
    <SiteHeader />

  <main class="wf-content-column">
    <h1 class="mt-4 mb-6 text-2xl font-medium text-gray-f">Access</h1>

    {#if loading}
        <p class="text-gray-7">Loading…</p>
    {:else if !access}
        <h2 style="color: var(--gray-f); font-size: 1.5rem; font-weight: 400">Sign in to manage access</h2>
        <a href="/library" class="wf-link mt-4 inline-block">Go to sign in →</a>
        <a href="/docs/api" class="wf-link ml-4">API reference</a>
    {:else}
        {#if error}<p class="mb-4 text-[13px]" style="color: var(--red)" data-testid="access-error">{error}</p>{/if}

        {#if access.scope.clerkAccount}
            {#key access}
                {@const email = guardedAccountEmail(access.scope)}
                <div class="mb-4 grid gap-2">
                    {#if email}<p class="wf-account-identity">{email}</p>{/if}
                    <AccountDataControls />
                    {#if import.meta.env.PUBLIC_WEFT_BILLING_PREVIEW === '1' && clerkPublishableKey().startsWith('pk_test_')}
                        <WeftPlusBilling />
                    {/if}
                </div>
            {/key}
        {/if}
        <a class="wf-link mr-4" href="/library">Open library</a>
        <button class="wf-link mb-4" onclick={() => void signOut()}>Sign out</button>
        <p class="text-[14px] leading-relaxed" style="color: var(--gray-7)">
            An API key lets an app read and edit your library. Only give it to apps you trust.
            <a href="/docs/api" class="wf-link">API reference</a>
        </p>

        {#if account && !account.recognized}
            <p class="mt-4 text-sm text-gray-7">Open your library on this browser to create an API key.</p>
            {#if !account.enrolled}
                <details class="mt-4 text-sm text-gray-7">
                    <summary class="cursor-pointer">Import an existing library</summary>
                    <label class="mt-2 block">
                        Choose the library key from the offline import. The key stays on this computer.
                        <input class="mt-2 block max-w-full" type="file" onchange={event => initial = event.currentTarget.files?.[0]} />
                    </label>
                </details>
            {/if}
        {/if}
        {#if account?.recognized || initial}
            <form onsubmit={(e) => { e.preventDefault(); void create() }} class="mt-6 flex min-w-0 flex-wrap items-center gap-3">
                <input
                    bind:value={newLabel}
                    aria-label="API key name" placeholder="API key name"
                    data-testid="key-label"
                    class="w-72 max-w-full border px-3 py-2 text-sm outline-none focus:border-[var(--blue)]"
                    style="border-color: var(--gray-3); border-radius: var(--radius); background: var(--gray-0); color: var(--gray-b)"
                />
                <button class="wf-link cursor-pointer whitespace-nowrap" type="submit" disabled={creating || !newLabel.trim()} data-testid="key-create">
                    {creating ? 'Creating…' : 'Create API key →'}
                </button>
            </form>
        {/if}
        {#if fresh}
            <div class="mt-4 border p-4" style="border-color: var(--blue); border-radius: var(--radius); background: var(--gray-0)">
                <p class="text-[13px]" style="color: var(--blue)">Save this key now. It’s only shown once.</p>
                <code class="mt-2 block max-h-24 overflow-auto break-all text-xs select-all" data-testid="key-secret">{fresh.key}</code>
                <div class="mt-3 flex gap-4">
                    <button class="wf-link cursor-pointer" type="button" onclick={() => void copy(fresh!.key, 'fresh')}>{copiedId === 'fresh' ? 'Copied' : 'Copy'}</button>
                    <button class="wf-link cursor-pointer" type="button" onclick={downloadKey}>Save as file</button>
                </div>
            </div>
        {/if}

        {#if all.length}
            <ul class="mt-8 divide-y border-t" style="border-color: var(--gray-2)">
                {#each all as r (r.id)}{@render row(r.kind, r.id, r.label, r.preview, r.lastUsedAt)}{/each}
            </ul>
        {:else}
            <p class="mt-8 text-gray-7">No devices or keys yet.</p>
        {/if}
    {/if}
  </main>

  <SiteFooter />
</div>
