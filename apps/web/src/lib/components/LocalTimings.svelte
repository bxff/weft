<script lang="ts">
    import { onMount } from 'svelte'
    import { downloadBytes } from '$lib/download'
    import type { Access } from '$lib/keys'
    import { browserTimings, timingLimit, type TimingHistory, type TimingSnapshot } from '$lib/local-timing'

    let { access, epoch }: { access: Access; epoch: string } = $props()
    let history: TimingHistory | undefined
    let snapshot = $state.raw<TimingSnapshot>()
    let expanded = $state(false)
    let busy = $state(false)
    let unavailable = $state(false)
    let shown = $state(20)
    const date = new Intl.DateTimeFormat(undefined, {
        month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
    })
    const label = (value: string) => value.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/^./, c => c.toUpperCase())
    const ms = (value: number) => value.toFixed(value < 1 ? 2 : 1) + ' ms'

    async function update(action: 'read' | 'pause' | 'clear' | 'download' = 'read') {
        if (busy || !access.current()) return
        history ??= browserTimings(access, epoch)
        if (!history) { unavailable = true; return }
        if (action === 'clear' && !confirm('Clear timing history in this browser? Your notes will stay unchanged.')) return
        busy = true
        try {
            if (action === 'pause') await history.pause(!snapshot?.paused)
            if (action === 'clear') await history.clear()
            const next = await history.read()
            if (!access.current() || !expanded) return
            snapshot = next
            unavailable = false
            if (action === 'download' && next.rows.length) {
                const file = JSON.stringify({ version: 1, unit: 'ms', rows: next.rows }, null, 2)
                downloadBytes(new Blob([file], { type: 'application/json' }), 'weft-timings.json')
            }
        } catch {
            snapshot = undefined
            unavailable = true
        } finally { busy = false }
    }

    onMount(() => {
        history = browserTimings(access, epoch)
        return history?.subscribe(() => { if (expanded) void update() })
    })
</script>

<section id="timings">
    <h2>Local timing history</h2>
    <p>This browser keeps up to {timingLimit} recent timings to help explain delays. They stay on this device and contain no note content or notebook names. Signing out removes access to this history.</p>
    <details ontoggle={event => {
        expanded = event.currentTarget.open
        if (expanded) void update()
        else { snapshot = undefined; shown = 20 }
    }}>
        <summary class="wf-link w-fit cursor-pointer">View timings</summary>
        {#if unavailable}
            <p role="status">Local timing history is unavailable. You can still edit and sync your notes.</p>
            <button class="wf-link" disabled={busy} onclick={() => update()}>Try again</button>
        {:else if snapshot}
            <div class="my-4 flex flex-wrap items-center gap-x-5 gap-y-2">
                <span role="status">{snapshot.paused ? 'Paused' : snapshot.limited ? 'Waiting for storage' : 'Recording'} · {snapshot.rows.length} of {timingLimit}</span>
                <button class="wf-link" disabled={busy} onclick={() => update('pause')}>{snapshot.paused ? 'Resume recording' : 'Pause recording'}</button>
                <button class="wf-link" disabled={busy || !snapshot.rows.length} onclick={() => update('download')}>Download JSON</button>
                <button class="wf-link" disabled={busy || !snapshot.rows.length} onclick={() => update('clear')}>Clear history</button>
            </div>
            {#each snapshot.rows.slice(0, shown) as row}
                {@const total = row.stages.reduce((sum, [, elapsed]) => sum + elapsed, 0)}
                <details class="border-t border-gray-2 text-sm tabular-nums">
                    <summary class="cursor-pointer py-3">
                        <span class="float-right ml-2 font-medium text-gray-f">{ms(total)}</span>
                        <strong class="text-gray-f">{label(row.kind)}</strong> · {label(row.result)}
                        <time class="mt-1 block">{date.format(row.at)}</time>
                    </summary>
                    <div class="mb-4 grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-1.5">
                        {#each row.stages as [stage, elapsed]}
                            <span>{label(stage)}</span>
                            <span class="h-2 overflow-hidden rounded-sm bg-gray-2">
                                <span class="block h-full bg-gray-8" style:width={total ? (elapsed / total * 100) + '%' : '0'}></span>
                            </span>
                            <span class="text-right text-gray-f">{ms(elapsed)}</span>
                        {/each}
                    </div>
                    {#if row.bytes !== undefined || row.count !== undefined}
                        <div class="mb-4 flex gap-4">
                            {#if row.bytes !== undefined}<span>{row.bytes.toLocaleString()} bytes</span>{/if}
                            {#if row.count !== undefined}<span>Count {row.count.toLocaleString()}</span>{/if}
                        </div>
                    {/if}
                </details>
            {:else}
                <p>No timings recorded yet.</p>
            {/each}
            {#if shown < snapshot.rows.length}
                <button class="wf-link mt-3" onclick={() => { shown += 20 }}>Show older timings</button>
            {/if}
        {:else}
            <p role="status">Reading timings…</p>
        {/if}
    </details>
</section>
