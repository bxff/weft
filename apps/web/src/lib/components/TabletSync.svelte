<script lang="ts">
    import { onMount } from 'svelte'
    import { CloudCheck, RefreshCw } from '@lucide/svelte'
    import type { Library, TabletSyncStatus } from '../../../../../device/revisions/client'
    import type { Access } from '$lib/keys'

    let { library, access, empty }: { library: Library; access: Access; empty: boolean } = $props()
    let reports = $state.raw<TabletSyncStatus[]>([])
    let checked = $state(false)
    let unavailable = $state(false)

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

{#if unavailable || reports.length}
    <div role="status" class="mb-5 space-y-2 text-[13px] text-(--library-muted)">
        {#each reports as { device, phase, confirmed, scanned, pending, display, pairedPending }, i (device)}
            {@const name = reports.length > 1 ? 'Tablet ' + (i + 1) : 'Tablet'}
            <div class="flex items-start gap-2">
                {#if phase === 'synced' || phase === 'empty' || phase === 'paired' && confirmed}
                    <CloudCheck size={16} class="mt-0.5 shrink-0" />
                {:else if phase === 'checking' || phase === 'syncing'}
                    <RefreshCw size={16} class="mt-0.5 shrink-0" />
                {:else}
                    {@render tablet()}
                {/if}
                <div>
                    {#if phase === 'waiting'}
                        {reports.length > 1 ? name + ' · Waiting for a report.' : 'Waiting for your tablet.'}
                        Sync starts when your tablet is online.
                    {:else if phase === 'disconnected'}
                        {name} offline{pending ? ' · ' + pending + ' waiting to sync' : ''}
                    {:else}
                        {name} {display === 'awake' ? 'awake' : display === 'asleep' ? 'asleep' : 'online'} ·
                        {#if phase === 'oversized'}
                            {#if scanned}{confirmed} {confirmed === 1 ? 'file' : 'files'} synced so far.{/if}
                            A PDF or EPUB exceeds 128 MiB. Back up that file and its annotations separately.
                            <a class="wf-link" href="/docs/library#import-a-file">File limits</a>
                        {:else if phase === 'synced' || phase === 'paired'}
                            {#if confirmed}{confirmed} {confirmed === 1 ? 'file' : 'files'} synced with Weft{/if}
                            {#if pairedPending}
                                {confirmed ? ' · ' : ''}{pairedPending} reMarkable {pairedPending === 1 ? 'copy' : 'copies'} pending
                            {/if}
                        {:else if phase === 'empty'}
                            No files to sync
                        {:else if phase === 'syncing' || phase === 'stalled'}
                            {phase === 'stalled' ? 'Sync waiting' : 'Syncing'} · {confirmed} of {scanned} {scanned === 1 ? 'file' : 'files'}
                            <progress aria-label="Files synced" value={confirmed} max={scanned}></progress>
                        {:else}
                            Checking files…
                            {#if scanned}
                                {confirmed} {confirmed === 1 ? 'file' : 'files'} synced so far.
                            {/if}
                        {/if}
                    {/if}
                </div>
            </div>
        {:else}
            <div class="flex items-start gap-2">
                {@render tablet()}
                Can’t check tablet sync right now.
            </div>
        {/each}
    </div>
{:else if checked && empty}
    <p class="text-gray-7">Create a notebook or add your tablet in Settings.</p>
{/if}

{#snippet tablet()}
    <svg aria-hidden="true" class="mt-0.5 shrink-0" width="16" height="16" viewBox="0 0 16 16"
        fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round">
        <rect x="1" y="1.5" width="10.5" height="13" rx="1.25" />
        <path d="M3.25 2v12M14.5 2.5v8.75l-.5 1.5" />
    </svg>
{/snippet}

<style>
    progress {
        margin-inline: 0.25rem;
        vertical-align: middle;
        width: 6rem;
        height: 4px;
        appearance: none;
        overflow: hidden;
        border: 0;
        border-radius: 2px;
        background: var(--library-selection);
    }
    progress::-webkit-progress-bar { background: transparent; }
    progress::-webkit-progress-value { background: var(--library-muted); }
    progress::-moz-progress-bar { background: var(--library-muted); }
</style>
