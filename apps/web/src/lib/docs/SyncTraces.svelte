<script lang="ts">
    import series from './measurements.json'
    import mako from './mako.png'
    import TracePlot from './TracePlot.svelte'
    import { canCompare, distribution, edits, visibleStages, type Recording } from './traces'

    const recordings = (series as Recording[]).map(visibleStages)
    const colors: Record<string, string[]> = {
        rebuild: ['#9aaaba', '#9671cb', '#167369'],
        usb: ['#315bca', '#9671cb', '#167369', '#d75936'],
        display: ['#315bca', '#0ca3ac', '#d49a12', '#9671cb', '#d55735', '#196856'],
        browser: ['#315bca', '#d49a12', '#9564c9', '#d55735', '#16735e', '#0d99a7', '#627789'],
    }
    let { kind }: { kind: string } = $props()
    const endpoints: Record<string, string> = {
        usb: 'Tablet reload', display: 'Complete display buffer', browser: 'Start of upload'
    }
    const format = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 })
    const fine = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 })
    const ms = (n: number) => n > 0 && n < 0.01 ? '<0.01' : n < 1 ? fine.format(n) : format.format(n)
    const summaries = recordings.map(r => {
        const rows = edits(r)
        return { rec: r, rows, stats: distribution(rows.map(s => s.total)),
            means: r.lanes.map((_, i) => distribution(rows.map(s => s.ms[i])).mean) }
    })
    const comparisons = $derived(summaries.filter(d => d.rec.kind === kind))
    const ceiling = $derived(Math.max(...comparisons.map(d => d.stats.mean)))
    let choice = $state.raw<Recording>()
    const featured = $derived(summaries.filter(x => x.rec.kind === kind && x.rec.featured)
        .sort((a,b) => featureOrder(a.rec) - featureOrder(b.rec)))
    function featureOrder(r: Recording) {
        return ['Mako p1', 'LIB p47', 'Pastes only'].indexOf(r.featured!)
    }
    const rec = $derived(choice?.kind === kind ? choice : (featured.find(x => x.rec.featured === 'Mako p1') ?? comparisons[0]).rec)
    const earlier = $derived(rec.featured && rec.page
        ? recordings.filter(r => canCompare(rec, r)).reverse() : [])
    let edition = $state<string>()
    const baseline = $derived(earlier.find(r => r.edition === edition) ?? earlier[0])
    const rebuilds = $derived(rec.page && rec.featured
        ? recordings.filter(r => r.kind === 'rebuild' && r.page === rec.page) : [])
    let group: HTMLElement
    function show(recording: Recording) {
        choice = recording
        group.scrollIntoView({ block: 'start' })
        group.focus({ preventScroll: true })
    }
</script>

<section aria-label={endpoints[kind]} class="measurements" bind:this={group} tabindex="-1">
    {#if featured.length}
        <div class="chooser" role="group" aria-label="Page and test">
            {#each featured as item}
                <button aria-pressed={item.rec === rec} onclick={() => choice = item.rec}>{item.rec.featured}</button>
            {/each}
        </div>
    {/if}
    {#if rec.featured?.startsWith('Mako') || rec.featured === 'Pastes only'}
        <div class="intro">
            <img src={mako} alt="Mako’s handwritten notes and diagrams" width="714" height="5494" />
            <div>
                <strong>3,287 strokes · 61,185 points</strong>
                <p>The page also holds 720 groups attached to text and 9,319 deletion records. The file starts at 1.52 MB.</p>
            </div>
        </div>
    {:else if rec.featured === 'LIB p47'}
        <div class="intro">
            <div>
                <strong>LIB rMLines · page 47</strong>
                <p>4,211 strokes and 371,692 points across three layers. The original 5.72 MB page contains 3,283 move references.</p>
            </div>
        </div>
    {/if}
    {#if earlier.length > 1}
        <div class="compare">
            <label>Compare with
                <select bind:value={edition}>
                    {#each earlier as run}
                        <option value={run.edition}>{run.edition}</option>
                    {/each}
                </select>
            </label>
            <span>Same {edits(rec).length} commands in the same order</span>
        </div>
    {/if}
    {#key baseline ?? rec}
        <TracePlot latest={rec} {baseline} {earlier} colors={colors[kind]} />
    {/key}
    {#if rebuilds.length === 4}
        {#key rec}
            <details class="records">
                <summary>Rebuilding every edit from scratch · {rec.page}</summary>
                <p>We sent the same 32 pairs of saved files through each builder twice on the tablet. The second pass reversed the build order. All 64 results per build matched the expected files byte for byte.</p>
                <p>These timings start with the two files already in memory. They include reading the original, finding the changes and reconstructing the result. They exclude network transfer, disk writes and the stock editor.</p>
                <TracePlot latest={rebuilds[3]} baseline={rebuilds[2]} colors={colors.rebuild} />
                <details class="records">
                    <summary>Earlier comparison with the shared builder</summary>
                    <TracePlot latest={rebuilds[1]} baseline={rebuilds[0]} colors={colors.rebuild} />
                </details>
            </details>
        {/key}
    {/if}
    <details class="records">
        <summary>All {comparisons.length} recordings through {endpoints[kind].toLowerCase()}</summary>
        <table aria-label={'Recordings through ' + endpoints[kind]}>
            <thead><tr>
                <th scope="col">Recording</th>
                <th scope="col" class="trend">Mean by stage</th>
                <th scope="col">Edits</th><th scope="col">Median</th><th scope="col">p95</th>
            </tr></thead>
            <tbody>
                {#each comparisons as item}
                    <tr class:current={item.rec === rec}>
                        <th scope="row"><button aria-pressed={item.rec === rec} onclick={() => show(item.rec)}>{item.rec.name}</button></th>
                        <td class="trend"><div>
                            {#each item.means as mean, i}<span style:width={100 * mean / ceiling + '%'} style:background={colors[kind][i]}></span>{/each}
                        </div></td>
                        <td>{item.rows.length}</td><td>{ms(item.stats.median)}</td><td>{ms(item.stats.p95)}</td>
                    </tr>
                {/each}
            </tbody>
        </table>
    </details>
</section>
<style>
    .measurements {
        --rule: var(--gray-3);
        --muted: var(--gray-8);
        color: var(--gray-e);
        font: .94rem/1.46 'Inter', system-ui, sans-serif;
        font-variant-numeric: tabular-nums;
        container-type: inline-size;
    }
    .measurements { scroll-margin-top: 5rem; outline: none; margin-block: 1.5rem 2.5rem; }
    .records { border-bottom: 1px solid var(--rule); padding-block: .75em; }
    .records summary { cursor: pointer; font-weight: 560; }
    .measurements p { margin: .3em 0 1.1em; color: var(--muted); }
    .chooser { display: flex; gap: .2em; flex-wrap: wrap; margin-bottom: 1.2em; }
    .chooser button { border: 1px solid var(--rule); padding: .42em .85em; border-radius: .42em; font-size: .94em; }
    .chooser button[aria-pressed=true] { color: var(--gray-0); background: var(--gray-e); border-color: var(--gray-e); }
    .intro { display: flex; align-items: center; gap: 1.25rem; margin-bottom: 1.5rem; }
    .compare { display: flex; flex-wrap: wrap; justify-content: space-between; gap: .6em; align-items: center; margin: .45rem 0 .9rem; font-size: .92em; }
    .compare span { color: var(--muted); }
    .compare select { font: inherit; font-weight: 560; color: inherit; background: var(--gray-0); border-radius: .36em; border: 1px solid var(--gray-4); margin-inline-start: .3em; padding: .32em .55em; cursor: pointer; }
    .intro strong { font-weight: 630; }
    .intro p { margin: .55em 0; color: inherit; }
    .intro img {
        display: block; width: clamp(7rem, 24cqi, 11rem); max-width: none; height: 5.8rem;
        object-fit: cover; object-position: top; border: 1px solid var(--rule);
    }

    .measurements table { font-size: .9em; margin-top: .4rem; }
    .measurements th, .measurements td { border: none; border-bottom: 1px solid var(--rule); text-align: right; padding: .47em .25em; }
    .measurements th:first-child { text-align: left; padding-left: .1em; }
    .measurements th.trend { text-align: left; }
    .trend { width: 27%; }
    .trend div { width: 100%; background: var(--gray-2); display: flex; height: .8em; overflow: hidden; border-radius: .15em; }
    .current th button { color: var(--gray-f); font-weight: 650; }
    button { color: inherit; text-align: left; cursor: pointer; }
    button:hover { text-decoration: underline; }
    @container (max-width: 550px) {
        .trend { display: none; }
        .measurements .intro { gap: .85rem; }
        .intro img { width: 6.3rem; height: 6rem; }
        .intro div { font-size: .88em; }
        .measurements table { font-size: .835em; }
    }
</style>
