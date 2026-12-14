<script lang="ts">
    import { onMount } from 'svelte'
    import { CloudCheck, RefreshCw, Tablet } from '@lucide/svelte'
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
        {#each reports as { device, phase, confirmed, scanned, pending }, i (device)}
            {@const name = reports.length > 1 ? 'Tablet ' + (i + 1) : 'Tablet'}
            <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
                {#if phase === 'waiting'}
                    <Tablet size={16} /> {reports.length > 1 ? name + ' · Waiting for a report.' : 'Waiting for your tablet.'}
                    Keep your tablet awake and on Wi-Fi.
                {:else if phase === 'oversized'}
                    <Tablet size={16} /> {name} ·
                    {#if scanned}{confirmed} of {scanned} {scanned === 1 ? 'file' : 'files'} synced.{/if}
                    A PDF or EPUB exceeds 128 MiB. Back up that file and its annotations separately.
                    <a class="wf-link" href="/docs/library#import-a-file">File limits</a>
                {:else if phase === 'synced'}
                    <CloudCheck size={16} /> {name} synced · {confirmed} {confirmed === 1 ? 'file' : 'files'}
                {:else if phase === 'disconnected'}
                    <Tablet size={16} /> {name} offline{pending ? ' · ' + pending + ' waiting to sync' : ''}
                {:else if phase === 'empty'}
                    <CloudCheck size={16} /> {name} connected · No files to sync
                {:else}
                    <RefreshCw size={14} />
                    {#if phase === 'syncing'}
                        {name} syncing · {confirmed} of {scanned} {scanned === 1 ? 'file' : 'files'}
                        <progress aria-label="Files synced" value={confirmed} max={scanned}></progress>
                    {:else}
                        {name} connected · Checking files…
                    {/if}
                    <span>Keep your tablet awake and on Wi-Fi.</span>
                {/if}
            </div>
        {:else}
            <div class="flex items-center gap-2">
                <Tablet size={16} />
                Can’t check tablet sync right now.
            </div>
        {/each}
    </div>
{:else if checked && empty}
    <p class="text-gray-7">Create a notebook or add your tablet in Settings.</p>
{/if}

<style>
    progress {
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
