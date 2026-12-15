<script lang="ts">
    import { onMount } from 'svelte'
    import type { Library, TabletSyncStatus } from '../../../../../device/revisions/client'
    import type { Access } from '$lib/keys'

    let { library, access, empty, tabletOnly, free }: {
        library: Library; access: Access; empty: boolean; tabletOnly: number; free: boolean
    } = $props()
    let reports = $state.raw<TabletSyncStatus[]>([])
    let checked = $state(false)
    let unavailable = $state(false)

    const inRing = $derived(reports.some(r => !['waiting', 'disconnected', 'oversized'].includes(r.phase)))
    let expanded = $state('')
    function closeOutside(event: PointerEvent) {
        if (expanded && event.target instanceof Element && !event.target.closest('[data-tablet-sync]')) expanded = ''
    }
    onMount(() => {
        const controller = new AbortController()
        const signal = AbortSignal.any([access.signal, controller.signal])
        let timer: ReturnType<typeof setTimeout>
        let reading = false
        async function refresh() {
            if (signal.aborted || reading || document.hidden) return
            clearTimeout(timer)
            reading = true
            try {
                const next = await library.tabletStatus(AbortSignal.any([signal, AbortSignal.timeout(12_000)]))
                if (signal.aborted) return
                reports = next
                checked = true
                unavailable = false
            } catch {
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
        void refresh()
        return () => { controller.abort(); clearTimeout(timer) }
    })
</script>

<svelte:window onpointerdown={closeOutside} />

{#if unavailable || reports.length}
    <div role="status" class="mb-5 space-y-2 text-[13px] text-(--library-muted)">
        {#each reports as { device, phase, confirmed, scanned, pending, display, pairedPending, transferring }, i (device)}
            {@const name = reports.length > 1 ? 'Tablet ' + (i + 1) : 'Tablet'}
            {@const done = confirmed ?? 0}
            {@const remaining = (pending ?? 0) + (pairedPending ?? 0)}
            {@const total = done + remaining + tabletOnly}
            {@const waiting = remaining - (transferring ?? 0)}
            {@const label = name + (display === 'awake' ? ' awake' : display === 'asleep' ? ' asleep' : ' online')}
            {@const details = done + ' synced' + (transferring ? ', ' + transferring + ' syncing' : '') + ', ' + waiting + ' pending' + (tabletOnly ? ', ' + tabletOnly + ' not syncing' : '')}
            {#if phase === 'waiting'}
                <div class="flex items-center gap-2">
                    {@render tablet()}
                    {reports.length > 1 ? name + ' · Waiting for a report.' : 'Waiting for your tablet.'} Sync starts when your tablet is online.
                </div>
            {:else if phase === 'disconnected'}
                {name} offline{remaining ? ' · ' + remaining + ' waiting to sync' : ''}
            {:else if phase === 'oversized'}
                {label} · {#if scanned}{done} synced so far.{/if}
                A PDF or EPUB exceeds 128 MiB. Back up that file and its annotations separately.
                <a class="wf-link" href="/docs/library#import-a-file">File limits</a>
            {:else if phase === 'empty' && !tabletOnly}
                {label} · No files to sync
            {:else}
                {@const checking = phase === 'checking'}
                <div role="group" data-tablet-sync aria-label={name + " sync"} class="relative w-fit"
                    onpointerleave={e => { if (e.pointerType === 'mouse') expanded = '' }}>
                    <button type="button" class="flex items-center gap-2 leading-5 cursor-pointer"
                        aria-describedby={'sync-' + device} aria-expanded={expanded === device} aria-controls={'sync-' + device}
                        onpointerenter={e => { if (e.pointerType === 'mouse') expanded = device }}
                        onfocus={() => expanded = device} onblur={() => expanded = ''}
                        onclick={() => expanded = device}
                        onkeydown={e => { if (e.key === 'Escape') expanded = '' }}>
                        <svg class="shrink-0" class:checking width="18" height="18" viewBox="0 0 20 20"
                            fill="none" stroke="currentColor" stroke-width="2.5"
                            role="progressbar" aria-label="Tablet sync progress" aria-valuemin="0"
                            aria-valuenow={checking ? undefined : done} aria-valuemax={checking ? undefined : total}
                            aria-valuetext={checking ? 'Checking files' : details}>
                            <circle cx="10" cy="10" r="8" stroke="var(--gray-5)" />
                            {#if checking}
                                <circle cx="10" cy="10" r="8" pathLength="100" stroke-dasharray="28 72" />
                            {:else}
                                {#if tabletOnly}
                                    <circle cx="10" cy="10" r="8" pathLength="100" transform="rotate(-90 10 10)"
                                        stroke="var(--red)" stroke-dasharray="100" stroke-dashoffset={-100 * (total - tabletOnly) / total} />
                                {/if}
                                {#if transferring}
                                    <circle cx="10" cy="10" r="8" pathLength="100" transform="rotate(-90 10 10)"
                                        stroke="var(--blue)" stroke-dasharray="100" stroke-dashoffset={100 * (waiting + tabletOnly) / total} />
                                {/if}
                                <circle cx="10" cy="10" r="8" pathLength="100" transform="rotate(-90 10 10)"
                                    stroke="var(--green)" stroke-dasharray="100" stroke-dashoffset={100 * (remaining + tabletOnly) / total} />
                            {/if}
                        </svg>
                        <span>{label}</span>
                    </button>
                    <div id={'sync-' + device} hidden={expanded !== device} role="tooltip"
                        class="absolute left-0 top-full z-20 w-max max-w-[min(20rem,calc(100vw-2rem))] rounded-md border border-gray-3 bg-gray-1 px-3 py-2 font-sans text-xs leading-5 text-gray-f shadow-md">
                        {#if checking}Checking files…{:else if phase === 'stalled'}Sync waiting{:else if phase === 'syncing' && transferring === undefined}Syncing now{/if}
                        {#if scanned}<div style:color="var(--green)">{done} of {scanned} {scanned === 1 ? 'file' : 'files'} synced with Weft</div>{/if}
                        {#if transferring}<div style:color="var(--blue)">{transferring} syncing now</div>{/if}
                        {#if pending && pending > (transferring ?? 0)}<div class="text-gray-7">{pending - (transferring ?? 0)} pending</div>{/if}
                        {#if pairedPending}<div class="text-gray-7">{pairedPending} reMarkable {pairedPending === 1 ? 'copy' : 'copies'} pending</div>{/if}
                        {@render windowInfo()}
                    </div>
                </div>
            {/if}
        {:else}
            <div class="flex items-center gap-2">
                {@render tablet()}
                Can’t check tablet sync right now.
            </div>
        {/each}
    </div>
{:else if checked && empty}
    <p class="text-gray-7">Create a notebook or add your tablet in Settings.</p>
{/if}

{#if tabletOnly && !inRing}
    <div class="mb-5 max-w-sm text-xs leading-5">{@render windowInfo()}</div>
{/if}

{#snippet windowInfo()}
    {#if tabletOnly}
        <div style:color="var(--red)">{tabletOnly} {tabletOnly === 1 ? 'file' : 'files'} on tablet · Not syncing</div>
    {/if}
    {#if free}
        <p class="mt-1 text-gray-7">Weft Free syncs files for 50 days after you last open them. Older files may pause sooner if storage fills up.</p>
    {/if}
    {#if tabletOnly}
        <p class="mt-1 text-gray-7">Open a file on your tablet or select it here to request sync.</p>
    {/if}
{/snippet}

{#snippet tablet()}
    <svg aria-hidden="true" class="shrink-0" width="16" height="16" viewBox="0 0 16 16"
        fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round">
        <rect x="1" y="1.5" width="10.5" height="13" rx="1.25" />
        <path d="M3.25 2v12M14.5 2.5v8.75l-.5 1.5" />
    </svg>
{/snippet}

<style>
    @media (prefers-reduced-motion: no-preference) {
        .checking { animation: spin 1s linear infinite; }
    }
    @keyframes spin { to { transform: rotate(360deg); } }
</style>
