<script lang="ts">
    import { Minus, Plus, RotateCcw, X } from '@lucide/svelte'
    import { tick } from 'svelte'
    import { renderers, groups, drawings, captures, labels, pageFor, cropFor, sourceFor } from '../../../bench/ink-parity/samples'

    let { index, choice = $bindable('') }: { index: number; choice?: string } = $props()
    const group = $derived([...groups, drawings, captures][index])
    const paired = $derived(group === drawings)
    const hardware = $derived(group === captures)
    const columns = $derived(renderers.filter(([id]) => {
        if (paired) return id === 'weft' || id === 'librm_lines'
        return !hardware || id !== 'rmc'
    }))
    let compare = $state('weft')
    let all = $state(false)
    let trigger: HTMLButtonElement
    let panel: HTMLDivElement

    async function openSample(id: string, renderer: string, button: HTMLButtonElement) {
        const peer = renderer === 'paper-pro' ? 'weft' : renderer
        if (choice === id && compare === peer && !all && button === trigger) {
            close()
            return
        }
        trigger = button
        compare = peer
        all = false
        choice = id
        await tick()
        if (choice === id) panel.scrollIntoView({ block: 'nearest' })
    }
    function close() {
        choice = ''
        pointers.clear()
        trigger.focus({ preventScroll: true })
        trigger.scrollIntoView({ block: 'nearest' })
    }
    const current = $derived(pageFor(choice || 'writing'))
    const width = $derived(current.bounds[2] - current.bounds[0])
    const height = $derived(current.bounds[3] - current.bounds[1])
    const shown = $derived(paired ? columns : columns.filter(([id]) => all || id === 'paper-pro' || id === compare))

    function initialView() {
        const [left, top, right, bottom] = cropFor(choice || 'writing')
        return { x: (left + right) / 2, y: (top + bottom) / 2, w: right - left, ratio: (right - left) / (bottom - top) }
    }
    let view = $derived(initialView())
    const span = $derived(view.w / view.ratio)
    const fitWidth = $derived(Math.max(width, height * view.ratio))
    function fit() {
        view = { x: width / 2, y: height / 2, w: width, ratio: width / height }
    }
    function setView(x: number, y: number, w: number) {
        const clamp = (v: number, size: number, length: number) =>
            length >= size ? size / 2 : Math.min(size - length / 2, Math.max(length / 2, v))
        view = { x: clamp(x, width, w), y: clamp(y, height, w / view.ratio), w, ratio: view.ratio }
    }
    function zoom(factor: number, dx = 0, dy = 0) {
        const w = Math.max(12, Math.min(fitWidth, view.w / factor))
        setView(view.x + dx * (view.w - w), view.y + dy * (view.w - w), w)
    }
    function imageRect(e: WheelEvent | PointerEvent) {
        return (e.currentTarget as HTMLElement).querySelector('svg')!.getBoundingClientRect()
    }
    function wheel(e: WheelEvent) {
        if (!e.ctrlKey && !e.metaKey) return
        e.preventDefault()
        const r = imageRect(e)
        zoom(Math.exp(-e.deltaY / 100), (e.clientX - r.left) / r.width - 0.5, (e.clientY - r.top - r.height / 2) / r.width)
    }
    // All panels share a single rectangle in source pixels, including during a pinch.
    const pointers = new Map<number, {x: number; y: number}>()
    function down(e: PointerEvent) {
        if (e.button !== 0) return
        const target = e.currentTarget as HTMLElement
        target.setPointerCapture(e.pointerId)
        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
    }
    function move(e: PointerEvent) {
        const prev = pointers.get(e.pointerId)
        if (!prev) return
        const rect = imageRect(e)
        const other = [...pointers.values()].find(p => p !== prev)
        const unit = view.w / rect.width
        if (other) {
            const oldDistance = Math.hypot(other.x - prev.x, other.y - prev.y)
            const distance = Math.hypot(other.x - e.clientX, other.y - e.clientY)
            if (oldDistance && distance) zoom(distance / oldDistance,
                (other.x - rect.left) / rect.width - 0.5, (other.y - rect.top - rect.height / 2) / rect.width)
        } else {
            setView(view.x - (e.clientX - prev.x) * unit, view.y - (e.clientY - prev.y) * unit, view.w)
        }
        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
    }
    function key(e: KeyboardEvent) {
        const step = view.w / 8
        switch (e.key) {
            case 'ArrowLeft': setView(view.x - step, view.y, view.w); break
            case 'ArrowRight': setView(view.x + step, view.y, view.w); break
            case 'ArrowUp': setView(view.x, view.y - step, view.w); break
            case 'ArrowDown': setView(view.x, view.y + step, view.w); break
            case '+': case '=': zoom(1.5); break
            case '-': zoom(1 / 1.5); break
            case 'Home': view = initialView(); break
            default: return
        }
        e.preventDefault()
    }
</script>

<svelte:window onkeydown={e => { if (group.rows.includes(choice) && e.key === 'Escape') close() }} />

<div class="matrix" class:paired class:hardware>
    <table aria-label={group.title}>
        <caption>Compared <time datetime="2026-12-27">27 Dec 2026</time> at 1× zoom</caption>
        <thead>
            <tr>
                <th scope="col">Sample</th>
                {#each columns as [key, name]}
                    <th scope="col">
                        {name}
                        {#if key === 'paper-pro'}<small>Reference</small>{/if}
                    </th>
                {/each}
            </tr>
        </thead>
        <tbody>
            {#each group.rows as id}
                {@const page = pageFor(id)}
                {@const [left, top, right, bottom] = cropFor(id)}
                <tr class:active={choice === id}>
                    <th scope="row">
                        {#if paired || hardware}
                            <a class="wf-link" href={sourceFor(id)}>{labels[id]}</a>
                        {:else}
                            {labels[id] ?? id}
                        {/if}
                        {#if id === 'taps'}<small>First two taps held still.</small>{/if}
                    </th>
                    {#each columns as [key, name]}
                        <td>
                            <button class="thumb" class:selected={choice === id && (paired || all || key === compare || key === 'paper-pro')}
                                type="button" aria-expanded={choice === id} aria-label="Enlarge {group.title}, {labels[id] ?? id}, {name}"
                                onclick={event => openSample(id, key, event.currentTarget)}>
                                <svg viewBox="0 0 {right - left} {bottom - top}" aria-hidden="true">
                                    <svg width={right - left} height={bottom - top} overflow="hidden">
                                        <image x={-left} y={-top} href="/ink/pages/{page.sample}-{key}.png"
                                            width={page.bounds[2] - page.bounds[0]} height={page.bounds[3] - page.bounds[1]} />
                                    </svg>
                                </svg>
                            </button>
                        </td>
                    {/each}
                </tr>
                {#if choice === id}
                    <tr class="expanded">
                        <td colspan={columns.length + 1}>
                            {@render detail()}
                        </td>
                    </tr>
                {/if}
            {/each}
        </tbody>
    </table>
</div>

{#snippet detail()}
    <div class="viewer" bind:this={panel}>
        <div class="controls">
            {#if !paired}
                <button type="button" class="wf-link" onclick={() => all = !all}>{all ? 'Show pair' : 'Show all'}</button>
            {/if}
            <button type="button" class="wf-link" onclick={fit}>{hardware ? 'Full capture' : 'Full page'}</button>
            <button type="button" class="icon minus" aria-label="Zoom out" disabled={view.w >= fitWidth} onclick={() => zoom(1 / 1.5)}><Minus size={16}/></button>
            <button type="button" class="icon" aria-label="Zoom in" disabled={view.w <= 12} onclick={() => zoom(1.5)}><Plus size={16}/></button>
            <button type="button" class="icon" aria-label="Reset view" onclick={() => view = initialView()}><RotateCcw size={15}/></button>
            <button type="button" class="icon" aria-label="Close comparison" onclick={close}><X size={17}/></button>
        </div>
        <div class="panes" class:all>
            {#each shown as [id, name] (id)}
                <div class="pane">
                    <span>{name}</span>
                    <button class="image" type="button" aria-label="{name}, {labels[choice] ?? choice}. Use arrow keys to pan and plus or minus to zoom."
                        onpointerdown={down} onpointermove={move} onlostpointercapture={e => pointers.delete(e.pointerId)}
                        onkeydown={key} onwheel={wheel} ondblclick={() => zoom(2)}
                        onclick={e => { if (e.detail === 0) zoom(1.5) }}>
                        <svg viewBox="0 0 {view.w} {span}" style:aspect-ratio={view.ratio} aria-hidden="true">
                            <image href="/ink/pages/{current.sample}-{id}.png" {width} {height}
                                x={view.w / 2 - view.x} y={span / 2 - view.y} />
                        </svg>
                    </button>
                </div>
            {/each}
        </div>
    </div>
{/snippet}

<style>
    .matrix { container-type: inline-size; }
    .matrix table { display: table; table-layout: fixed; font-size: 0.8125rem; line-height: 1.3; }
    .matrix thead {
        display: table-header-group; position: sticky; top: 0; z-index: 1;
        width: auto; height: auto; overflow: visible; clip-path: none;
        background: var(--gray-0); box-shadow: 0 1px var(--gray-3);
    }
    .matrix tbody { display: table-row-group; }
    .matrix tr { display: table-row; padding: 0; border: 0; }
    .matrix th, .matrix td, .matrix td + td {
        display: table-cell; vertical-align: middle; text-align: center;
        border: 0; border-bottom: 1px solid var(--gray-3); padding: 0; margin: 0;
    }
    .matrix th { padding: 0.65rem 0.2rem; }
    .matrix th:first-child { width: 19%; text-align: left; }
    .matrix small { display: block; margin-top: 0.2rem; font-size: 0.72rem; color: var(--gray-b); }
    .matrix .thumb {
        display: block; width: 100%; background: white; cursor: zoom-in;
        padding: 0.3rem; aspect-ratio: 1.67; color: var(--blue);
    }
    .paired .thumb, .hardware .thumb { aspect-ratio: 1.9; }
    .paired tbody tr:first-child .thumb, .hardware tbody tr:first-child .thumb { aspect-ratio: 1.06; }
    .paired .thumb > svg { max-height: 100%; }
    .matrix .thumb:is(:hover, :focus-visible) { outline: 1px solid currentColor; outline-offset: -2px; }
    .matrix .thumb > svg { display: block; width: 100%; height: 100%; overflow: hidden; }
    .matrix caption { caption-side: bottom; text-align: left; padding-top: 0.65rem; color: var(--gray-b); }
    @container (max-width: 590px) {
        .matrix table { display: flex; flex-direction: column; }
        .matrix tbody, .matrix thead { display: block; }
        .matrix caption { order: 1; }
        .matrix thead small { font-size: 0.9em; }
        .matrix tbody small { display: inline; margin-left: 0.25rem; }
        .matrix tr { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); }
        .hardware tr { grid-template-columns: repeat(3, minmax(0, 1fr)); }
        .paired tr { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .matrix thead th:first-child { display: none; }
        .matrix th:first-child { grid-column: 1 / -1; width: auto; }
        .matrix tbody th { border: 0; padding: 0.5rem 0 0; }
        .matrix thead th { padding-inline: 0; font-size: clamp(9px, 3cqw, 13px); align-content: center; }
        .matrix .thumb { padding: 0.15rem; aspect-ratio: 1.35; }

    }
    .matrix .expanded td { grid-column: 1 / -1; }
    .matrix .active th { color: var(--blue); }
    .matrix .thumb.selected { box-shadow: inset 0 -2px var(--blue); }
    .viewer { scroll-margin-block: 8rem 1rem; padding: 0 0 1rem; }
    .controls { display: flex; align-items: center; margin-block: 0.4rem; }
    .controls .wf-link { margin-right: 1rem; padding-block: 0.6rem; }
    .icon { display: grid; place-items: center; width: 2.125rem; height: 2.125rem; cursor: pointer; }
    .icon:hover { color: var(--blue); background: var(--gray-2); }
    .icon:disabled { opacity: 0.4; cursor: default; }
    .minus { margin-left: auto; }
    .panes { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; }
    .pane { display: flex; flex-direction: column-reverse; gap: 0.65rem; }
    .pane span { color: var(--gray-7); }
    .image {
        display: grid; place-items: center; width: 100%; height: auto;
        cursor: grab; touch-action: none; user-select: none;
    }
    .image:active { cursor: grabbing; }
    .image svg { display: block; width: auto; max-width: 100%; max-height: 16rem; overflow: hidden; pointer-events: none; }
    .paired .image svg { max-height: 55vh; }
    .image image { image-rendering: pixelated; }
    .all { grid-template-columns: 1fr; gap: 0; }
    .all .pane { display: grid; grid-template-columns: 19% minmax(0, 1fr); text-align: left; align-items: center; padding-block: 0.4rem; }
    .all .pane + .pane { border-top: 1px solid var(--gray-2); }
    .all .image svg { max-height: 6rem; }
    @container (max-width: 590px) {
        .controls .wf-link { margin-right: 0.65rem; font-size: 0.75rem; }
        .icon { width: 2rem; }
        .panes { grid-template-columns: 1fr; }
        .image svg { max-height: 11rem; }
        .all .pane { grid-template-columns: 5rem minmax(0, 1fr); font-size: 0.75rem; }
    }
</style>
