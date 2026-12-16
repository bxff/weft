<script lang="ts">
    import { onMount } from 'svelte'
    import { ChevronDown, X } from '@lucide/svelte'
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

    const multiple = $derived(reports.length > 1)
    const panelId = $props.id()
    let trigger = $state<HTMLButtonElement>()
    let expanded = $state(false)
    let pinned = $state(false)
    function close() {
        expanded = pinned = false
    }
    function dismiss() {
        trigger?.focus({ preventScroll: true })
        close()
    }
    function toggle() {
        if (pinned) close()
        else expanded = pinned = true
    }
    function statusLabel({ phase, display }: TabletSyncStatus) {
        if (!connected) return 'Last known'
        if (phase === 'waiting') return 'Waiting'
        if (phase === 'oversized') return 'File too large'
        if (phase === 'disconnected') return 'Offline'
        return display === 'awake' ? 'Awake' : display === 'asleep' ? 'Asleep' : 'Online'
    }
    function caption(report: TabletSyncStatus) {
        if (!connected) return 'Browser offline'
        return report.phase === 'oversized' ? statusLabel(report) : 'Tablet ' + statusLabel(report).toLowerCase()
    }
    function progress({ phase, scanned, confirmed, pending, pairedPending, transferring }: TabletSyncStatus) {
        if (phase === 'checking' && connected) return 'Checking files…'
        const queued = (pending ?? 0) - (transferring ?? 0)
        return [
            scanned && (confirmed ?? 0) + ' synced',
            transferring && transferring + (connected ? ' syncing' : ' syncing at last check'),
            queued && queued + ' queued',
            pairedPending && pairedPending + (pairedPending === 1 ? ' copy pending' : ' copies pending'),
        ].filter(Boolean).join(' · ')
    }
    function handleKey(event: KeyboardEvent) {
        if (event.key !== 'Escape' || !expanded) return
        if (trigger?.parentElement?.contains(document.activeElement)) dismiss()
        else close()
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

<svelte:window onpointerdown={closeOutside} onkeydown={handleKey} />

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
        <button bind:this={trigger} type="button" aria-live="polite" class="flex min-h-9 items-center gap-2 rounded-md leading-5 cursor-pointer" class:text-sm={multiple}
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
                    <span>{caption(reports[0])}</span>
                {/if}
            {:else}
                {#if !multiple}{@render tablet()}{/if}
                <span>{!connected ? 'Browser offline' : reports.length ? reports.length + ' tablets'
                    : unavailable ? 'Status unknown' : 'Not syncing'}</span>
                {#if multiple}<ChevronDown size={15} aria-hidden="true" />{/if}
            {/if}
        </button>
        <div id={panelId} hidden={!expanded} role="group" aria-label="Tablet sync details"
            class:multiple class="sync-panel absolute right-0 top-full z-30 w-max rounded-lg border px-3 py-2 text-xs leading-5 shadow-md">
            {#if multiple}
                <div class="flex items-center justify-between pb-1">
                    <strong class="text-base font-semibold text-(--gray-f)">Tablet sync</strong>
                    <button type="button" aria-label="Close tablet sync" class="-mr-2 grid size-9 cursor-pointer place-items-center rounded-full hover:bg-(--library-control)" onclick={dismiss}>
                        <X size={18} aria-hidden="true" />
                    </button>
                </div>
            {/if}
            {#each reports as report, i (report.device)}
                {#if multiple}
                    {@const counts = progress(report)}
                    <details>
                        <summary>
                            {@render indicator(report)}
                            <span class="device-name">Tablet {i + 1}</span>
                            <span class="device-state">{statusLabel(report)}</span>
                            <ChevronDown size={18} aria-hidden="true" />
                            {#if counts}<span class="counts">{counts}</span>{/if}
                        </summary>
                        <div class="breakdown">{@render breakdown(report)}</div>
                    </details>
                {:else}
                    {@render breakdown(report)}
                {/if}
            {:else}
                {#if !connected}Reconnect to check tablet sync.{:else if unavailable}Can’t check tablet sync right now.{/if}
            {/each}
            {@render windowInfo()}
        </div>
    </div>
{/if}

{#snippet breakdown(report: TabletSyncStatus)}
    {@const { ageMs, syncConfirmed, phase, confirmed, scanned, pending, pairedPending, transferring } = report}
    {#if ageMs !== undefined}
        {@const time = new Date(received - ageMs)}
        <div class="flex justify-between gap-3">
            {syncConfirmed ? 'Last synced' : 'Last report'}
            <time datetime={time.toISOString()}>{reportTime.format(time)}</time>
        </div>
    {/if}
    {#if phase === 'waiting'}
        Sync starts when your tablet is online.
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
{/snippet}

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
        {#if multiple}
            <span class="size-6 shrink-0 rounded-full border-2 border-dashed border-(--gray-5)" aria-hidden="true"></span>
        {:else}
            {@render tablet()}
        {/if}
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
        {#if multiple}
            <div class="held-files">
                <span class="size-2 justify-self-center rounded-full bg-(--red)"></span>
                {tabletOnly} {tabletOnly === 1 ? 'file' : 'files'} on tablet only
            </div>
        {:else}
            {@render row('Tablet only', tabletOnly, 'var(--red)')}
        {/if}
    {/if}
    {#if free}
        <div class="wf-plan flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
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
    .wf-plan {
        margin-top: 4px;
        border-top: 1px solid var(--library-edge);
        padding-top: 4px;
    }
    .multiple {
        --ring: 22px;
        --gap: 10px;
        --arrow: 20px;
        width: 20rem;
        font: 14px/1.5 system-ui, sans-serif;
        border-radius: 16px;
        padding: 10px 18px 16px;
        box-shadow: 0 5px 22px #0001, 0 2px 4px #0001;
    }
    details + details, .held-files { border-top: 1px solid var(--library-edge); }
    summary, .held-files {
        display: grid;
        grid-template-columns: var(--ring) minmax(0, 1fr);
        align-items: center;
        column-gap: var(--gap);
        line-height: 22px;
    }
    summary {
        cursor: pointer;
        grid-template-columns: var(--ring) minmax(0, 1fr) auto var(--arrow);
        padding: 14px 0;
    }
    summary::-webkit-details-marker { display: none; }
    summary > :first-child { width: var(--ring); height: var(--ring); }
    summary > :global(svg:last-of-type) { justify-self: center; }
    details[open] summary > :global(svg:last-of-type) { transform: rotate(180deg); }
    .device-name { color: var(--gray-f); font-size: 15px; font-weight: 500; }
    .device-state { font-size: 14px; }
    .counts, .breakdown {
        font-size: 13px;
        line-height: 20px;
        font-variant-numeric: tabular-nums;
    }
    .counts { grid-column: 2 / -1; margin-top: 2px; }
    details[open] .counts { display: none; }
    details[open] summary { padding-bottom: 6px; }
    .breakdown {
        margin-inline: calc(var(--ring) + var(--gap)) calc(var(--arrow) + var(--gap));
        padding-bottom: 14px;
        line-height: 23px;
    }
    .held-files { padding-top: 12px; color: var(--gray-e); }
    .multiple .wf-plan {
        padding-top: 12px;
        margin-top: 0;
        font-size: 13px;
    }
    .held-files + .wf-plan {
        margin-left: calc(var(--ring) + var(--gap));
        padding-top: 2px;
        border: 0;
    }
    @media (max-width: 639px) {
        .multiple {
            position: fixed;
            inset: auto 0 0;
            width: 100%;
            max-width: none;
            border-radius: 20px 20px 0 0;
            padding: 14px 20px max(22px, env(safe-area-inset-bottom));
            box-shadow: 0 -6px 24px #0001, 0 -1px 4px #0001;
        }
    }
    @media (prefers-reduced-motion: no-preference) {
        .checking { animation: spin 1s linear infinite; }
    }
    @keyframes spin { to { transform: rotate(360deg); } }
</style>
