<script lang="ts">
    import { onMount } from 'svelte'
    import { guardedAccountEmail, signOut } from '$lib/auth'
    import { clerkPublishableKey, encryptedSite } from '$lib/settings'
    import AccountDataControls from '$lib/components/AccountDataControls.svelte'
    import WeftPlusBilling from '$lib/components/WeftPlusBilling.svelte'
    import { watchAccess, type Access, type AccessEntry } from '$lib/keys'
    import SiteHeader from '$lib/components/SiteHeader.svelte'
    import EncryptedAccess from '$lib/components/EncryptedAccess.svelte'
    import SiteFooter from '$lib/components/SiteFooter.svelte'

    let loading = $state(true)
    let error = $state<string | null>(null)
    let access = $state.raw<Access>()

    let devices = $state<AccessEntry[]>([])
    let keys = $state<AccessEntry[]>([])

    let encryptedSync = $state<boolean>()
    let encryptedOnly = $state(false)
    let keyScope = $state('encrypted')
    let newLabel = $state('')
    let creating = $state(false)
    let fresh = $state<{ id: string; key: string } | null>(null)
    let confirming = $state<string | null>(null)
    let copiedId = $state<string | null>(null)

    onMount(() => watchAccess(next => {
        access = next
        fresh = confirming = copiedId = error = null
        newLabel = ''
        devices = []
        keys = []
        encryptedSync = undefined
        encryptedOnly = encryptedSite()
        keyScope = 'encrypted'
        creating = loading = false
        if (access) void refresh()
    }))

    async function refresh() {
        const session = access
        if (!session) return
        try {
            const [tablets, response] = await Promise.all([session.devices(), session.keys()])
            if (!session.current()) return
            devices = tablets.devices
            keys = response.keys
            // A relay downgrade must never redirect a pending key request to the ordinary API.
            encryptedSync ||= response.encryptedSync === true
            encryptedOnly ||= response.encryptedOnly === true
            error = null
        } catch (e) {
            if (session.current()) error = String(e instanceof Error ? e.message : e)
        }
    }

    async function create() {
        const session = access
        if (!session || encryptedSync === undefined || !newLabel.trim()) return
        creating = true
        try {
            const result = await session.create(newLabel.trim(), encryptedOnly || (encryptedSync && keyScope === 'encrypted'))
            if (!session.current()) return
            fresh = result
            copiedId = null
            newLabel = ''
            await refresh()
        } catch (e) {
            if (session.current()) error = String(e instanceof Error ? e.message : e)
        } finally {
            if (session.current()) creating = false
        }
    }

    async function doRevoke(kind: 'device' | 'key', id: string) {
        const session = access
        if (!session) return
        confirming = null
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
        await navigator.clipboard.writeText(text)
        copiedId = id
        setTimeout(() => { if (copiedId === id) copiedId = null }, 1500)
    }


    // devices + keys merged into one list, newest first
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
                {kind === 'device' ? 'device' : preview.startsWith('chs_') ? 'encrypted API key' : 'API key'} · <code>{preview}</code> · {fmtUsed(used)}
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

  <main class="min-w-0">
    <h1 class="mt-4 mb-6 text-2xl font-medium text-gray-f">Access</h1>

    {#if loading}
        <p class="text-gray-7">Loading…</p>
    {:else if !access}
        <h2 style="color: var(--gray-f); font-size: 1.5rem; font-weight: 400">Sign in to manage access</h2>
        <a href={encryptedOnly ? "/library" : "/settings"} class="wf-link mt-4 inline-block">Go to sign in →</a>
    {:else}
        {#if error}<p class="mb-4 text-[13px]" style="color: var(--red)" data-testid="access-error">{error}</p>{/if}

        {#if encryptedOnly}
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
        {/if}
        <p class="text-[14px] leading-relaxed" style="color: var(--gray-7)">
            {#if encryptedOnly}
                An API key lets an app sync encrypted notes. It needs your recovery key to read them.
                {#if access.scope.clerkAccount}Keep that key to open your exports.{/if}
            {:else}
                Manage paired tablets and API keys. Revoke access if you lose a tablet or stop using an app.
                See the <a href="/docs/api" class="wf-link">API reference</a>.
            {/if}
        </p>

        <div class="mt-6 flex flex-wrap items-center gap-3">
            <form onsubmit={(e) => { e.preventDefault(); void create() }} class="flex min-w-0 flex-wrap items-center gap-3">
                <input
                    bind:value={newLabel}
                    aria-label="API key name" placeholder="API key name"
                    data-testid="key-label"
                    class="w-72 max-w-full border px-3 py-2 text-sm outline-none focus:border-[var(--blue)]"
                    style="border-color: var(--gray-3); border-radius: var(--radius); background: var(--gray-0); color: var(--gray-b)"
                />
                {#if encryptedSync && !encryptedOnly}
                    <select aria-label="API key access" bind:value={keyScope} disabled={creating} class="text-sm text-gray-b">
                        <option value="encrypted">Encrypted notebooks</option>
                        <option value="ordinary">Unencrypted notebooks</option>
                    </select>
                {/if}
                <button class="wf-link cursor-pointer whitespace-nowrap" type="submit" disabled={encryptedSync === undefined || creating || !newLabel.trim()} data-testid="key-create">
                    {creating ? 'Creating…' : 'Create API key →'}
                </button>
            </form>
            {#if encryptedSync !== undefined && !encryptedOnly}
                <span class="text-gray-6">or</span>
                <a href="/install" class="wf-link cursor-pointer whitespace-nowrap" data-testid="pair-button">
                    Pair a device →
                </a>
            {/if}
        </div>
        {#if fresh}
            <div class="mt-4 border p-4" style="border-color: var(--blue); border-radius: var(--radius); background: var(--gray-0)">
                <p class="text-[13px]" style="color: var(--blue)">Copy this key now. You won’t see it again after you leave this page.</p>
                <div class="mt-2 flex items-center gap-2">
                    <code class="wf-icode min-w-0 flex-1 break-all py-2 text-[12px]" data-testid="key-secret">{fresh.key}</code>
                    <button class="wf-link cursor-pointer" type="button" onclick={() => void copy(fresh!.key, 'fresh')}>{copiedId === 'fresh' ? 'Copied' : 'Copy'}</button>
                </div>
            </div>
        {/if}

        {#if encryptedSync && !encryptedOnly}
            <details class="mt-6">
                <summary class="cursor-pointer text-sm">Encrypted notebooks · Preview</summary>
                {#key access}<EncryptedAccess {access} {refresh} />{/key}
            </details>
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
