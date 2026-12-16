<script lang="ts">
    import { onMount } from 'svelte'
    import type { Library, TabletSyncStatus } from '../../../../../device/revisions/client'
    import type { Access } from '$lib/keys'

    let { library, access, connected, empty, tabletOnly, free }: {
        library: Library; access: Access; connected: boolean; empty: boolean; tabletOnly: number; free: boolean
    } = $props()
    let reports = $state.raw<TabletSyncStatus[]>([])
    const reportTime = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    let received = $state(0)
    let checked = $state(false)
    let unavailable = $state(false)

    const panelId = $props.id()
    let expanded = $state(false)
    let pinned = $state(false)
    function close() {
        expanded = pinned = false
    }
    function toggle() {
        if (pinned) close()
        else expanded = pinned = true
    }
    function caption({ phase, display }: TabletSyncStatus, index?: number) {
        const name = index === undefined ? 'Tablet' : 'Tablet ' + (index + 1)
        if (!connected) return name
        if (phase === 'waiting') return name + ' waiting'
        if (phase === 'oversized') return index === undefined ? 'File too large' : name + ' · File too large'
        return name + (phase === 'disconnected' ? ' offline' : display === 'awake' ? ' awake' : display === 'asleep' ? ' asleep' : ' online')
    }
    function closeOutside(event: PointerEvent) {
        if (expanded && event.target instanceof Element && !event.target.closest('[data-tablet-sync]')) close()
    }
    onMount(() => {
        const controller = new AbortController()
        const signal = AbortSignal.any([access.signal, controller.signal])
        let timer: ReturnType<typeof setTimeout>
        let reading = false
        async function refresh() {
            if (signal.aborted || reading || document.hidden || !navigator.onLine) return
            clearTimeout(timer)
            reading = true
            try {
                const next = await library.tabletStatus(AbortSignal.any([signal, AbortSignal.timeout(12_000)]))
                if (signal.aborted) return
                if (!next.length && reports.length) close()
                received = Date.now()
                reports = next
                checked = true
                unavailable = false
            } catch {
                if (signal.aborted || !navigator.onLine) return
                close()
                unavailable = true
                reports = []
            } finally {
                reading = false
                const busy = reports.some(r => r.phase === 'waiting' || r.phase === 'checking' || r.phase === 'syncing')
                if (!signal.aborted) timer = setTimeout(refresh, busy ? 6000 : 30_000)
            }
        }
        document.addEventListener('visibilitychange', refresh, { signal })
        window.addEventListener('focus', refresh, { signal })
        window.addEventListener('online', refresh, { signal })
        void refresh()
        return () => { controller.abort(); clearTimeout(timer) }
    })
</script>

<svelte:window onpointerdown={closeOutside} onkeydown={event => { if (event.key === 'Escape') close() }} />

{#if connected && !unavailable && checked && !reports.length && !tabletOnly && empty}
    <div role="status" class="wf-tablet-sync ml-auto text-[13px] text-(--library-muted)">
        Create a notebook or add your tablet in Settings.
    </div>
{:else if !connected || unavailable || reports.length || checked && tabletOnly}
    <div role="group" data-tablet-sync class="wf-tablet-sync relative ml-auto flex justify-end text-[13px] text-(--library-muted)"
        onfocusout={event => {
            if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) close()
        }}
        onpointerleave={event => {
            if (event.pointerType === 'mouse' && !pinned && !event.currentTarget.matches(':focus-within')) close()
        }}>
        <button type="button" aria-live="polite" class="flex min-h-9 items-center gap-2 rounded-md leading-5 cursor-pointer"
            aria-describedby={panelId} aria-expanded={expanded} aria-controls={panelId}
            onpointerenter={event => { if (event.pointerType === 'mouse') expanded = true }}
            onfocus={event => { if (event.currentTarget.matches(':focus-visible')) expanded = true }}
            onclick={toggle}>
            {#if reports.length === 1}
                {@render indicator(reports[0])}
                {#if connected && reports[0].phase === 'waiting'}
                    <span class="max-[401px]:sr-only">Waiting for your tablet.</span>
                    <span class="min-[401px]:hidden" aria-hidden="true">Waiting</span>
                {:else}
                    <span>{connected ? caption(reports[0]) : 'Browser offline'}</span>
                {/if}
            {:else}
                {@render tablet()}
                <span>{!connected ? 'Browser offline' : reports.length ? reports.length + ' tablets'
                    : unavailable ? 'Status unknown' : 'Not syncing'}</span>
            {/if}
        </button>
        <div id={panelId} hidden={!expanded} role="group" aria-label="Tablet sync details"
            class="sync-panel absolute right-0 top-full z-30 w-max rounded-lg border px-3 py-2 text-xs leading-5 shadow-md">
            {#each reports as report, i (report.device)}
                {@const { ageMs, syncConfirmed, phase, confirmed, scanned, pending, pairedPending, transferring } = report}
                <div class="not-first:mt-2 not-first:border-t not-first:border-(--library-edge) not-first:pt-2">
                    {#if reports.length > 1}
                        <div class="flex items-center gap-2 font-medium text-(--gray-f)">
                            {@render indicator(report)}
                            {caption(report, i)}
                        </div>
                    {/if}
                    {#if ageMs !== undefined}
                        {@const time = new Date(received - ageMs)}
                        <div class="flex justify-between gap-3">
                            {syncConfirmed ? 'Last synced' : 'Last report'}
                            <time datetime={time.toISOString()}>{reportTime.format(time)}</time>
                        </div>
                    {/if}
                    {#if phase === 'waiting'}
                        {#if reports.length === 1}Sync starts when your tablet is online.{/if}
                    {:else if phase === 'empty' && !tabletOnly}No files to sync
                    {:else if phase === 'oversized'}
                        A PDF or EPUB exceeds 128 MiB. Back up that file and its annotations separately.
                        <a class="wf-link" href="/docs/library#import-a-file">File limits</a>
                    {/if}
                    {#if connected && phase === 'checking'}Checking files…{:else if phase === 'stalled'}Sync waiting{:else if connected && phase === 'syncing' && transferring === undefined}Syncing now{/if}
                    {#if scanned}{@render row('Synced with Weft', confirmed ?? 0, 'var(--green)')}{/if}
                    {#if transferring}{@render row(connected ? 'Syncing now' : 'Syncing at last check', transferring, 'var(--blue)')}{/if}
                    {#if pending && pending > (transferring ?? 0)}{@render row('Queued', pending - (transferring ?? 0))}{/if}
                    {#if pairedPending}{@render row('reMarkable pending', pairedPending)}{/if}
                </div>
            {:else}
                {#if !connected}Reconnect to check tablet sync.{:else if unavailable}Can’t check tablet sync right now.{/if}
            {/each}
            {@render windowInfo()}
        </div>
    </div>
{/if}

{#snippet indicator(report: TabletSyncStatus)}
    {@const { phase, confirmed, pending, pairedPending, transferring } = report}
    {@const done = confirmed ?? 0}
    {@const remaining = (pending ?? 0) + (pairedPending ?? 0)}
    <!-- Only the library knows the number of tablet-only files, not which tablet holds them. -->
    {@const held = reports.length === 1 ? tabletOnly : 0}
    {@const total = done + remaining + held}
    {@const waiting = remaining - (transferring ?? 0)}
    {@const details = done + ' synced' + (transferring ? ', ' + transferring + (connected ? ' syncing' : ' syncing at last check') : '') + ', ' + waiting + ' pending' + (held ? ', ' + held + ' not syncing' : '')}
    {@const checking = connected && phase === 'checking'}
    {#if phase === 'waiting'}
        {@render tablet()}
    {:else}
        <svg class="shrink-0" class:checking width="18" height="18" viewBox="0 0 20 20"
            fill="none" stroke="currentColor" stroke-width="2.5"
            role="progressbar" aria-label="Tablet sync progress" aria-valuemin="0"
            aria-valuenow={checking || !total ? undefined : done} aria-valuemax={checking || !total ? undefined : total}
            aria-valuetext={checking ? 'Checking files' : details}>
            <circle cx="10" cy="10" r="8" stroke="var(--gray-5)" />
            {#if checking}
                <circle cx="10" cy="10" r="8" pathLength="100" stroke-dasharray="28 72" />
            {:else if total}
                {#if held}
                    <circle cx="10" cy="10" r="8" pathLength="100" transform="rotate(-90 10 10)"
                        stroke="var(--red)" stroke-dasharray="100" stroke-dashoffset={-100 * (total - held) / total} />
                {/if}
                {#if transferring}
                    <circle cx="10" cy="10" r="8" pathLength="100" transform="rotate(-90 10 10)"
                        stroke="var(--blue)" stroke-dasharray="100" stroke-dashoffset={100 * (waiting + held) / total} />
                {/if}
                <circle cx="10" cy="10" r="8" pathLength="100" transform="rotate(-90 10 10)"
                    stroke="var(--green)" stroke-dasharray="100" stroke-dashoffset={100 * (remaining + held) / total} />
            {/if}
        </svg>
    {/if}
{/snippet}

{#snippet row(label: string, count: number, color?: string)}
    <div class="flex justify-between gap-4" style:color>{label} <span class="tabular-nums">{count}</span></div>
{/snippet}

{#snippet windowInfo()}
    {#if tabletOnly}
        <div class={reports.length > 1 ? 'mt-2 border-t border-(--library-edge) pt-2' : ''}>
            {@render row('Tablet only', tabletOnly, 'var(--red)')}
        </div>
    {/if}
    {#if free}
        <div class="mt-1 flex flex-wrap items-center justify-between gap-x-3 border-t border-(--library-edge) pt-1 text-gray-7">
            <span>Free · 50 days after last open</span>
            {#if access.scope.clerkAccount && connected}
                <a class="wf-link" href="/settings#weft-plus">Upgrade to Weft+</a>
            {/if}
        </div>
    {/if}
{/snippet}

{#snippet tablet()}
    <svg aria-hidden="true" class="shrink-0" width="18" height="18" viewBox="0 0 16 16"
        fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round">
        <rect x="1" y="1.5" width="10.5" height="13" rx="1.25" />
        <path d="M3.25 2v12M14.5 2.5v8.75l-.5 1.5" />
    </svg>
{/snippet}

<style>
    .sync-panel {
        background: var(--gray-1);
        border-color: var(--library-edge);
        color: var(--library-muted);
        max-width: min(20rem, 100vw - 2rem);
        max-height: 60dvh;
        overflow-y: auto;
    }
    @media (prefers-reduced-motion: no-preference) {
        .checking { animation: spin 1s linear infinite; }
    }
    @keyframes spin { to { transform: rotate(360deg); } }
</style>
