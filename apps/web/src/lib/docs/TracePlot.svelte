<script lang="ts">
    import { distribution, edits, fromFirstInput, longestStep, rebuildTime, strokeChange, runChanges, scaleFor, type Recording, type Edit } from './traces'
    import { stageHelp } from './stage-help'
    let explain = $state(true)
    let { latest, baseline, colors, earlier = [] }: {
        latest: Recording, baseline?: Recording, colors: string[], earlier?: Recording[]
    } = $props()
    const format = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 })
    const fine = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 })
    const bytes = (n: number) => format.format(n) + ' B'
    const ms = (n: number) => n > 0 && n < 0.01 ? '<0.01' : n < 1 ? fine.format(n) : format.format(n)
    const runs = $derived((baseline ? [baseline, latest] : [latest]).map(r => {
        const rows = edits(r)
        return { rec: r, rows, total: distribution(rows.map(row => row.total)) }
    }))
    const all = $derived(runs.flatMap(run => run.rows))
    const scale = $derived(scaleFor(all))
    const last = $derived(runs[runs.length - 1])
    const count = $derived(last.rows.length)
    let chosen = $state<number>()
    let plot: HTMLDivElement
    const cursor = $derived(chosen ?? (latest.kind === 'usb'
        ? all.length - count + last.rows.findIndex(row => row.total === last.total.p95) : 0))
    const active = $derived(runs[Math.floor(cursor / count)])
    const rec = $derived(active.rec)
    const rows = $derived(active.rows)
    const total = $derived(active.total)
    const index = $derived(cursor % count)
    const selected = $derived(rows[index])
    const rebuild = $derived(rec.sections.findIndex(s => s.title === 'Inside a full native rebuild'))
    const built = $derived(rebuildTime(rec, selected) ?? 0)
    const firstInput = $derived(distribution(rows.map(fromFirstInput)))

    const highlights = [
        ['Build native page', 'Build the page'],
        ['Check current files', 'Check current files'],
        ['Publish replacements', 'Install files'],
        ['Certify installation', 'Check installed files'],
        ['Signal to receipt', 'After D-Bus to receipt'],
    ]
    function detail(r: Recording, label: string) {
        const section = r.sections.findIndex(s => s.labels.includes(label))
        const column = r.sections[section].labels.indexOf(label)
        return (row: Edit) => row.extra[section][column]
    }

    function navigate(e: KeyboardEvent) {
        const next = { ArrowLeft: cursor - 1, ArrowRight: cursor + 1, Home: 0, End: all.length - 1 }[e.key]
        if (next === undefined) return
        e.preventDefault()
        chosen = Math.max(0, Math.min(all.length - 1, next))
        plot.querySelectorAll('button')[chosen].focus()
    }
</script>

{#snippet breakdown(labels: string[], section = -1)}
    {@const detail = labels.map((label, i) => {
        const times = rows.map(r => (section === -1 ? r.ms : r.extra[section])[i])
        return { label, ...distribution(times) }
    })}
    {@const max = Math.max(0.001, ...detail.map(r => r.mean))}
    <table aria-label={section < 0 ? 'Distribution by stage' : rec.sections[section].title}>
        <thead><tr>
            <th scope="col">Stage · ms</th>
            <th scope="col" class="trend">Relative time</th>
            {#if section >= 0}<th scope="col" class="sample">#{index + 1}</th>{/if}
            <th scope="col">Mean</th>
            <th scope="col">Median</th>
            <th scope="col">p95</th>
            <th scope="col" class="maximum">Max</th>
        </tr></thead>
        <tbody>
            {#each detail as part, i}
                {@const color = section < 0 ? colors[i] : '#417879'}
                <tr class:explained={explain && section >= 0}>
                    <th scope="row">{#if section < 0}<i style:background={color}></i>{/if}{part.label}</th>
                    <td class="trend"><div><span style:width={100 * part.mean / max + '%'} style:background={color}></span></div></td>
                    {#if section >= 0}<td class="sample">{ms(selected.extra[section][i])}</td>{/if}
                    <td>{ms(part.mean)}</td><td>{ms(part.median)}</td>
                    <td>{ms(part.p95)}</td><td class="maximum">{ms(part.max)}</td>
                </tr>
                {#if explain && section >= 0}
                    <tr class="explanation"><td colspan="7">{stageHelp[part.label]}</td></tr>
                {/if}
            {/each}
        </tbody>
        {#if section === -1}
            <tfoot><tr>
                <th scope="row">{rec.kind === 'usb' ? 'Final input to D-Bus' : 'Full interval'}</th><td class="trend"></td>
                <td>{ms(total.mean)}</td><td>{ms(total.median)}</td>
                <td>{ms(total.p95)}</td><td class="maximum">{ms(total.max)}</td>
            </tr>
            {#if rec.kind === 'usb'}
                <tr>
                    <th scope="row">First input to D-Bus</th><td class="trend"></td>
                    <td>{ms(firstInput.mean)}</td><td>{ms(firstInput.median)}</td>
                    <td>{ms(firstInput.p95)}</td><td class="maximum">{ms(firstInput.max)}</td>
                </tr>
            {/if}
            </tfoot>
        {/if}
    </table>
{/snippet}

{#snippet compareRow(label: string, get: (r: Edit, recording: Recording) => number, color?: string)}
    <tr>
        <th scope="row">{#if color}<i style:background={color}></i>{/if}{label}</th>
        {#each runs as run}
            {@const times = distribution(run.rows.map(row => get(row, run.rec)))}
            <td>{ms(times.median)}</td>
            <td>{ms(times.p95)}</td>
        {/each}
    </tr>
{/snippet}

<section aria-label={latest.name}>
    {#if !baseline}
    <div class="heading">
        <strong>{rec.name}</strong><span>Median {ms(total.median)} ms · p95 {ms(total.p95)} ms</span>
    </div>
    {/if}
    {#if latest.kind === 'usb'}
        <p class="endpoint">Bars start at the <strong>final input</strong> and end when the tablet signals the stock editor. Time spent dragging or typing is shown separately.</p>
    {/if}
    <div class="legend">
        {#each rec.lanes as lane, i}<span><i style:background={colors[i]}></i>{lane}</span>{/each}
    </div>
    <div class="plots" bind:this={plot}>
        {#each runs as run, j}
            <div class="panel">
                <div class="chart">
                    {#each [0, 1, 2, 3, 4] as step}
                        <div class="rule" style:bottom={step * 25 + '%'} aria-hidden="true">
                            <span>{format.format(scale * step / 4)}</span>
                        </div>
                    {/each}
                    {#each run.rows as row, i}
                        {@const pos = j * count + i}
                        {@const title = (baseline ? run.rec.edition + ' · ' : '') + `Edit ${i + 1} · ${row.action} · ${ms(row.total)} ms`}
                        <button class="bar" class:paired={i === index && pos !== cursor} aria-label={title} {title}
                            aria-pressed={pos === cursor} tabindex={pos === cursor ? 0 : -1}
                            onfocus={() => chosen = pos} onkeydown={navigate} onclick={() => chosen = pos}>
                            {#each row.ms as value, k}
                                <span style:height={100 * value / scale + '%'} style:background={colors[k]}></span>
                            {/each}
                        </button>
                    {/each}
                </div>
                {#if baseline}
                    <div class="caption">
                        <strong>{run.rec.edition}</strong>
                        <span>Median {ms(run.total.median)} ms · p95 {ms(run.total.p95)} ms</span>
                    </div>
                {:else}
                    <div class="axis">
                        <span>1</span>
                        <span>{count === 32 ? 'Two rounds of 16 edits' : 'Edit order →'}</span>
                        <span>{count}</span>
                    </div>
                {/if}
            </div>
        {/each}
    </div>
    <div class="observation" aria-live="polite">
        <strong>#{index + 1} · {selected.action}{baseline ? ` · ${rec.edition}` : ''} · {ms(selected.total)} ms</strong>
        {#if baseline}
            {@const other = runs[active === last ? 0 : 1]}
            <span class="against">{other.rec.edition} · {ms(other.rows[index].total)} ms</span>
        {/if}
        {#each rec.lanes as lane, i}
            {#if selected.ms[i]}<span><i style:background={colors[i]}></i>{lane} {ms(selected.ms[i])} ms</span>{/if}
        {/each}
    </div>
    <div class="facts">
        {format.format(selected.ink)} strokes · {bytes(selected.file)} page{rec.kind === 'rebuild' ? '' : ' · ' + bytes(selected.up) + ' up'}{#if selected.objects} + {bytes(selected.objects)} objects{/if}{#if selected.down !== undefined} · {bytes(selected.down)} down{/if}
        {#if selected.lead !== undefined}
            <div>{ms(selected.lead)} ms from first to final input · {ms(fromFirstInput(selected))} ms including the action · {selected.commits} local {selected.commits === 1 ? 'save' : 'saves'}</div>
        {/if}
        {#if selected.incomplete !== undefined} · Last incomplete sample at {ms(selected.incomplete)} ms.{/if}
        {#if selected.lower !== undefined && selected.upper !== undefined}
            <div>Completion bounds of {ms(selected.lower)}–{ms(selected.upper)} ms.</div>
        {/if}
        {#if selected.outside}<div>{selected.outside} pixels also changed outside the observation area.</div>{/if}
        {#if selected.error !== undefined}Clock uncertainty ±{ms(selected.error)} ms.{/if}
    </div>
    {#if rec.edition && rec.kind === 'usb'}
        {@const save = longestStep(rec, selected, 'Browser save')}
        {@const install = longestStep(rec, selected, 'Tablet receiver')}
        {@const upload = selected.ms[0]}
        {@const received = upload + selected.ms[1]}
        <div class="clock" role="group" aria-label="Follow this edit">
            <p><strong>{strokeChange(selected)}</strong> The clock starts at the final input.</p>
            <dl>
                <dt style:border-color={colors[0]}>0–{ms(upload)} ms</dt>
                <dd>
                    <strong>The browser saves the edit.</strong>
                    {#if save}
                        Its longest local save step was <strong>{save.name} · {ms(save.duration)} ms</strong>.
                        {stageHelp[save.name]}
                    {/if}
                </dd>
                <dt style:border-color={colors[1]}>{ms(upload)}–{ms(received)} ms</dt>
                <dd>
                    <strong>The relay stores the encrypted change.</strong>
                    It took {ms(detail(rec, 'Upload to relay')(selected))} ms to reach the relay,
                    {ms(detail(rec, 'Relay')(selected))} ms to check, store and announce it,
                    and {ms(detail(rec, 'Notify to receiver')(selected))} ms for the tablet to start reading.
                </dd>
                <dt style:border-color={colors[2]}>{ms(received)}–{ms(selected.total)} ms</dt>
                <dd>
                    <strong>The tablet installs the page and signals the editor.</strong>
                    {#if install}
                        Its longest step was <strong>{install.name} · {ms(install.duration)} ms</strong>.
                        {stageHelp[install.name]}
                    {/if}
                </dd>
            </dl>
            <p class="facts">Weft recorded the reload {ms(detail(rec, 'Signal to receipt')(selected))} ms after the signal.
                This run didn’t measure the screen.</p>
        </div>
    {/if}
    {#if rebuild >= 0}
        <p class="rebuild">
            {#if built > 0}
                Of the time spent building the page, <strong>{ms(built)} ms</strong> went to reconstructing its records and order.
            {:else}
                The receiver kept the verified page and applied the change to it.
            {/if}
        </p>
    {/if}
    {#if selected.moves !== undefined}
        <p class="rebuild">
            {format.format(selected.moves)} {selected.moves === 1 ? 'ink update' : 'ink updates'} during layout.
            {#if selected.rekeys !== undefined}
                {format.format(selected.rekeys)} {selected.rekeys === 1 ? 'ordering key changed' : 'ordering keys changed'} on the canvas.
            {/if}
            Chromium observed {ms(detail(rec, 'Long tasks after upload')(selected))} ms
            of long tasks after upload in the first second after the edit.
        </p>
    {/if}
    {#if earlier.length && latest.kind === 'usb'}
        <details class="versions">
            <summary>Edit #{index + 1} · {selected.action} across {earlier.length + 1} runs</summary>
            <p class="facts">Each row shows one observation of the same command. The note describes the change in that build.
                Disk and browser scheduling also vary between runs. The difference between neighboring totals
                cannot tell you how much a change saved.</p>
            <table aria-label="Same edit across runs">
                <thead>
                    <tr><th scope="col">Run · ms</th><th scope="col">Browser</th><th scope="col">Link</th>
                        <th scope="col">Tablet</th><th scope="col">Total</th></tr>
                </thead>
                {#each [...earlier, latest] as recording}
                    {@const sample = edits(recording)[index]}
                    {@const full = rebuildTime(recording, sample)}
                    <tbody class:inspecting={recording === rec}>
                        <tr>
                            <th scope="row">{recording.edition}</th>
                            <td>{ms(sample.ms[0])}</td><td>{ms(sample.ms[1])}</td>
                            <td>{ms(sample.ms[2] + (sample.ms[3] ?? 0))}</td>
                            <td><strong>{ms(sample.total)}</strong></td>
                        </tr>
                        <tr>
                            <td colspan="5">
                                {#if recording.edition}
                                    <span class="change">{runChanges[recording.edition]}</span>
                                {/if}
                                {#if full !== undefined}
                                    {#if full > 0}<strong>Full rebuild {ms(full)} ms</strong>{:else}No full rebuild recorded{/if} ·
                                {/if}
                                Outbox checks {ms(detail(recording, 'Check outbox')(sample))} ms
                                · Wait for reply {ms(detail(recording, 'Await response')(sample))} ms
                            </td>
                        </tr>
                    </tbody>
                {/each}
            </table>
            <p class="facts">Each run used the same page and command sequence. The browser column includes outbox checks.
                The link runs from upload to receiver. Waiting for the reply can overlap delivery, so its duration is shown separately.</p>
        </details>
    {/if}
    <h3>Where the time went</h3>
    {#if baseline}
        <table class="comparison" aria-label="Comparison by stage">
            <thead>
                <tr><th scope="col" rowspan="2">Stage · ms</th>
                    {#each runs as run}<th scope="colgroup" colspan="2">{run.rec.edition}</th>{/each}
                </tr>
                <tr>{#each runs as run}<th scope="col">Median</th><th scope="col">p95</th>{/each}</tr>
            </thead>
            <tbody>
                {#each rec.lanes as lane, i}
                    {@render compareRow(lane, row => row.ms[i], colors[i])}
                {/each}
            </tbody>
            {#if rec.kind === 'usb'}
            <tbody class="totals">
                {@render compareRow('Final input to D-Bus', row => row.total)}
            </tbody>
            <tbody>
                {@render compareRow('First to final input', row => row.lead ?? 0)}
                {@render compareRow('First input to D-Bus', fromFirstInput)}
            </tbody>
            <tbody>
                <tr><th class="group" colspan="5" scope="rowgroup">Selected steps within the receiver</th></tr>
                {#each highlights.slice(0, -1) as [label, title]}
                    {@render compareRow(title, (row, recording) => detail(recording, label)(row))}
                {/each}
            </tbody>
            <tbody class="later">
                {@render compareRow('After D-Bus to receipt', (row, recording) => detail(recording, 'Signal to receipt')(row))}
            </tbody>
            {:else}
                <tbody class="totals">{@render compareRow('Total in memory', row => row.total)}</tbody>
            {/if}
        </table>
        <p class="facts">Each column uses all {count} edits. The median and p95 of a total come from complete edits. Individual stage percentiles don’t add up.</p>
    {:else}
        {@render breakdown(rec.lanes)}
    {/if}
    <p class="facts">{rec.note}</p>
    {#if rec.sections.length}
    <details class="chronology">
        <summary>Timing for every step{baseline ? ` · ${rec.edition}` : ''} · edit #{index + 1} and all {rows.length} edits</summary>
        <label class="explain"><input type="checkbox" bind:checked={explain} /> Explain each step</label>
        {#if rec.kind === 'usb'}
            <p>The signal ends the main clock. Add the browser, link and receiver once.
                The other tables zoom in on those times or show work that continued afterward.</p>
        {/if}
        {#if baseline}{@render breakdown(rec.lanes)}{/if}
        {#each rec.sections as section, i}
            <div class="substep">
                <strong>{section.title}</strong>
                <p>{section.caption}</p>
                {@render breakdown(section.labels, i)}
            </div>
        {/each}
    </details>
    {/if}
        {#if rec.seed}
            {@const setup = rec.rows[0]}
            <details>
                <summary>Setup paste{baseline ? ` · ${rec.edition}` : ''} · {ms(setup.total)} ms</summary>
                <p>This paste set up the page. The chart starts with the next edit.</p>
                <p>{format.format(setup.ink)} strokes · {bytes(setup.up)} up{#if setup.objects} + {bytes(setup.objects)} in objects{/if}.
                    {#each rec.lanes as lane, i}{lane} {ms(setup.ms[i])} ms. {/each}
                    {#if setup.aborted}Chromium reported a cancellation after an object upload returned HTTP 200. The page was checked after recovery.{/if}
                </p>
            </details>
        {/if}
</section>
<style>
    section { font-variant-numeric: tabular-nums; margin-bottom: 0; }
    .heading, .legend, .axis, .observation { display: flex; align-items: center; flex-wrap: wrap; gap: .35em .98em; }
    .heading, .axis { justify-content: space-between; }
    .heading strong { font-size: 1.1em; font-weight: 640; letter-spacing: -.02em; }
    .heading span { font-size: .9em; }
    .plots { display: flex; gap: 1.1rem; margin-inline: 3rem .2rem; }
    .panel { flex: 1; min-width: 0; }
    .panel + .panel .rule span { display: none; }
    .panel + .panel { position: relative; }
    .panel + .panel::before {
        content: ''; position: absolute; left: -.55rem; top: 1.35rem;
        height: clamp(12rem, 36cqi, 17rem); border-inline-start: 1px solid var(--gray-4);
    }
    .caption { text-align: center; margin: .66rem 0 1.15rem; }
    .caption strong { font-size: .96em; font-weight: 620; }
    .caption span { display: block; color: var(--muted); font-size: .88em; }
    .against { color: var(--muted); }
    .observation:has(.against) { margin-block: .15rem .46rem; }
    .observation:has(.against) strong { width: 100%; }
    .observation .against { width: 100%; white-space: normal; margin: -.14rem 0 .4rem; }
    .comparison { table-layout: fixed; width: 100%; }
    .comparison thead th[colspan] { text-align: center; font-weight: 640; color: inherit; }
    .comparison th[colspan], .comparison td:nth-child(even), .comparison thead tr + tr th:nth-child(odd) { border-inline-start: 1px solid var(--rule); }
    .comparison td, .comparison th { padding-inline: .58em; }
    .bar.paired { box-shadow: 0 .26em var(--gray-7); }
    .bar { cursor: pointer; color: inherit; }
    section h3 { font: 620 1.12rem/1.2 'Inter', system-ui, sans-serif; margin: 1.6rem 0 .8rem; letter-spacing: -.025em; }
    .legend { column-gap: 1em; margin-top: .75rem; font-size: .92em; }
    i { display: inline-block; margin-inline-end: .38em; width: .76em; height: .76em; border-radius: .14em; }
    .chart {
        height: clamp(12rem, 36cqi, 17rem);
        position: relative;
        display: flex;
        gap: clamp(1px, .28cqi, 3px);
        margin: 1.35rem 0 .25rem;
        isolation: isolate;
    }
    .rule {
        position: absolute;
        width: 100%;
        border-bottom: 1px solid var(--rule);
        z-index: -1;
    }
    .rule span {
        white-space: nowrap;
        position: absolute;
        inset-inline-end: calc(100% + .48em);
        font-size: .88em;
        color: var(--muted);
        transform: translateY(-50%);
    }
    .bar {
        flex: 1;
        padding: 0;
        border: none;
        background: transparent;
        border-radius: 0;
        display: flex;
        min-width: 0;
        flex-direction: column-reverse;
        justify-content: flex-start;
    }
    .bar:hover { background: color-mix(in srgb, var(--gray-5) 15%, transparent); }
    .bar[aria-pressed="true"] { box-shadow: 0 .26em var(--gray-e); }
    .bar[aria-pressed="true"] span { filter: saturate(1.25) brightness(1.12); }
    .chart:has(.bar:hover) .bar:not(:hover) { opacity: .75; }
    .endpoint, .rebuild { font-size: .92em; line-height: 1.5; margin: .5em 0 .85em; }
    .endpoint { color: var(--muted); }
    .sample { font-weight: 625; }
    .substep .trend { width: 14%; }
    .bar:focus-visible { outline: 3px solid var(--blue); outline-offset: 1px; }
    .axis, table, .observation, .facts { font-size: .91em; }
    .axis { margin: .45em 0 1rem; }
    .axis, .facts, thead { color: var(--muted); }

    .observation { margin-top: .6em; }
    .facts { line-height: 1.48; margin-top: .28rem; }
    .observation span, .legend span { white-space: nowrap; }
    section table { margin: 0; }
    section th, section td { text-align: right; padding: .42em .24em; border: 0; border-bottom: 1px solid var(--rule); }
    section thead th { color: var(--muted); font-weight: 510; }
    section th:first-child { text-align: left; width: 31%; padding-left: .1em; }
    .comparison thead tr + tr th:first-child { text-align: right; width: auto; padding-inline: .58em; }
    .comparison .group { padding-top: 1.2em; font-weight: 620; color: var(--muted); }
    .later th, .later td { border-top: 2px solid var(--rule); }
    .clock { margin-top: 1.1rem; font-size: .92em; }
    .clock dl { display: grid; grid-template-columns: auto 1fr; align-items: baseline; gap: .68em 1em; margin: .8em 0; }
    .clock p, .clock dd { margin: 0; line-height: 1.5; }
    .clock dt { border-left: 3px solid; padding-left: .6em; white-space: nowrap; font-weight: 560; }
    @container (max-width: 540px) {
        .clock dl { grid-template-columns: 1fr; gap: .18em; }
        .clock dd + dt { margin-top: .6em; }
    }
    .bar.paired, .bar[aria-pressed="true"] { outline: 1.5px solid var(--gray-9); outline-offset: 1px; z-index: 1; }
    .bar.paired { outline: 1px dashed var(--gray-8); }
    .bar[aria-pressed="true"]:focus-visible { outline: 2px solid var(--blue); }
    section .trend { width: 23%; text-align: left; }
    .trend div { width: 100%; background: var(--gray-2); }
    .trend div, .trend span { display: block; height: .72em; border-radius: .15em; }
    .totals th, .totals td, section tfoot th, section tfoot td { background: var(--gray-2); font-weight: 650; padding-block: .55em; }
    .substep { margin-top: 1.4rem; }
    details { border-bottom: 1px solid var(--rule); padding: .68rem 0; }
    details table { margin-top: .5rem; }
    .explain { display: flex; align-items: center; gap: .45em; font-size: .95em; font-weight: 500; margin-top: 1em; cursor: pointer; }
    .explain input { appearance: auto; accent-color: var(--blue); width: 1.05em; height: 1.05em; }
    section tr.explained > * { border-bottom: 0; padding-bottom: .1em; }
    section tr.explanation > td { text-align: left; color: var(--muted); padding: .1em .16em .82em; line-height: 1.46; font-size: .96em; white-space: normal; }
    .versions table { width: 100%; }
    .versions tbody tr:first-child > * { border-bottom: 0; padding-bottom: .08em; }
    .versions td[colspan] { text-align: left; color: var(--muted); font-size: .94em; padding-top: .05em; }
    .versions .change { display: block; color: var(--gray-d); margin: .1em 0 .22em; line-height: 1.43; }
    .versions tbody tr:last-child > td { padding-bottom: .72em; }
    .versions .inspecting { background: var(--gray-2); }
    .versions th:first-child { width: 27%; }
    summary { font-weight: 560; cursor: pointer; }
    details p { color: var(--muted); font-size: .91em; }
    @container (max-width: 580px) {
        .plots { flex-direction: column; gap: .12em; margin-inline-start: 2.65em; }
        .panel + .panel .rule span { display: inline; }
        .panel + .panel::before { display: none; }
        .plots:has(.panel + .panel) .chart { height: 10.3rem; }
        .caption { margin: .45rem 0 .62rem; }
        .caption strong, .caption span { display: inline; margin: 0 .2em; font-size: .84em; }
    }
    @container (max-width: 535px) {
        .comparison th, .comparison td { padding-inline: .24em; }
        .trend { display: none; }
        table, .legend, .observation, .facts { font-size: .85em; }
        section th:first-child { width: 39%; }
        section th, section td { padding-inline: .17em; }
    }
    @container (max-width: 420px) {
        .maximum { display: none; }
        .comparison { font-size: .8em; }
        .comparison th:first-child { width: 32%; }
    }
</style>
