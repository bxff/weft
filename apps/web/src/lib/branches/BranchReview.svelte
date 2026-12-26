<script lang="ts">
    import { needsPage, needsPaper, type Branches, type Review, type Resolution } from '../../../../../device/revisions/branches'
    import { SvelteMap, SvelteSet } from 'svelte/reactivity'
    import { ArrowRight, GitMerge, RefreshCw } from '@lucide/svelte'
    import ReviewPage from './ReviewPage.svelte'

    type State = 'loading' | 'ready' | 'failed'
    type Choice = Resolution['choice']
    let { manager, review, templates, submit, refresh, busy, stale }: {
        manager: Branches
        review: Review
        templates: () => Promise<Uint8Array | undefined>
        submit: (choices: ReadonlyMap<string, Choice>, confirmedPaper: ReadonlySet<string>) => void
        refresh: () => void
        busy: boolean
        stale: boolean
    } = $props()

    const choices = new SvelteMap<string, Choice>()
    const checked = new SvelteSet<string>()
    let showIncoming = $state(false)
    const failures = new SvelteSet<string>()
    let index = $state(0)
    let before = $state<State>('loading')
    let after = $state<State>('loading')
    let revision = $state(0)
    const merging = $derived(review.action === 'merge')
    const page = $derived(review.pages[index])
    const conflicts = $derived(review.pages.flatMap(row => row.conflicts))
    const pending = $derived(conflicts.length - choices.size)
    const empty = $derived(needsPage(review.pages, choices))
    const unchecked = $derived(review.pages.some(row => needsPaper(row, choices) && !checked.has(row.id)))
    const compare = $derived(page && needsPaper(page, choices))
    // On Keep, compare the surviving annotations with their actual
    // destination, even when that destination had removed the page.
    const beforeSide = $derived.by(() => {
        if (compare && page && page.main !== page.branch) return page.main ? 'main' : 'branch'
        return merging !== showIncoming ? 'main' : 'branch'
    })
    const choosing = $derived(empty || page?.conflicts.some(c => !choices.has(c.id)))
    const allowed = $derived(!busy && !stale && !pending && !empty && !unchecked && !failures.size && before === 'ready' && after === 'ready')

    function select(i: number) {
        if (i === index) return
        index = i
        showIncoming = false
        before = after = 'loading'
    }

    function set(id: string, side: Choice) {
        if (choices.get(id) === side) return
        choices.set(id, side)
        const key = page?.conflicts.find(item => item.id === id)?.key
        if (key === 'pdf' || key === 'epub' || key === 'pagedata') checked.clear()
        else if (page) checked.delete(page.id)
        after = 'loading'
        revision++
    }

    function report(side: 'before' | 'after', state: State) {
        if (side === 'before') before = state
        else after = state
        // Switching between Main and the branch must not dismiss an error
        // on the other background. Only a successful retry can clear it.
        const key = index + '/' + (side === 'before' ? beforeSide : side)
        if (state === 'failed') failures.add(key)
        if (state === 'ready') failures.delete(key)
    }
</script>

<div class="direction">
    <span>{merging ? review.branch.name : 'Main'}</span>
    <ArrowRight size={15} aria-hidden="true" /><span class="sr-only">to</span>
    <span>{merging ? 'Main' : review.branch.name}</span>
</div>
{#if page}
    <p class="text-gray-8">
        {review.pages.length} changed {review.pages.length === 1 ? 'page' : 'pages'}
        {#if pending} · {pending} {pending === 1 ? 'choice' : 'choices'} left{/if}
    </p>
    <div class="comparison">
        <nav aria-label="Changed pages">
            {#each review.pages as row, i (row.id)}
                {@const remaining = row.conflicts.filter(c => !choices.has(c.id)).length}
                <button class="page" aria-current={i === index ? 'page' : undefined} onclick={() => select(i)} disabled={busy}>
                    <span>{row.name}</span>
                    <small>{row.kind === 'added' ? 'Added' : row.kind === 'removed' ? 'Removed' : 'Edited'}
                        {#if row.details?.length} · {row.details.join(' · ')}{/if}
                        {#if remaining} · {remaining} {remaining === 1 ? 'choice' : 'choices'}{/if}
                        {#if needsPaper(row, choices) && !checked.has(row.id)} · Check background{/if}
                    </small>
                </button>
            {/each}
        </nav>
        <div>
            {#key page}
                <div class="previews">
                    <section>
                        <h4>Before · {beforeSide === 'main' ? 'Main' : review.branch.name}</h4>
                        {#key beforeSide}
                            <ReviewPage {manager} {review} {page} {templates} {choices}
                                side={beforeSide} status={state => report('before', state)} />
                        {/key}
                    </section>
                    <ArrowRight size={16} aria-hidden="true" />
                    <section>
                        <h4>{choosing ? (merging ? 'Branch proposal' : 'Main proposal') : merging ? 'After merge' : 'After update'}</h4>
                        {#key revision}
                            <ReviewPage {manager} {review} {page} {templates} {choices}
                                side={choosing ? (merging ? 'branch' : 'main') : 'after'} status={state => report('after', state)} />
                        {/key}
                    </section>
                </div>
                {#each page.conflicts as item (item.id)}
                    <fieldset disabled={busy || stale}>
                        <legend>{item.label}</legend>
                        {#each ['main', 'branch'] as side}
                            {@const value = side === 'main' ? 'main' : 'branch'}
                            <label class:chosen={choices.get(item.id) === value}>
                                <input type="radio" name={item.id} checked={choices.get(item.id) === value}
                                    onchange={() => set(item.id, value)} />
                                <span>Use {value === 'main' ? 'Main' : 'branch'} · {item[value]}</span>
                            </label>
                        {/each}
                    </fieldset>
                {/each}
                {#if compare}
                    <div class="paper">
                        <p>The source document or page mapping changed. Annotations may land on different content.</p>
                        {#if page.main && page.branch}
                            <button class="wf-link" disabled={busy} onclick={() => { before = 'loading'; showIncoming = !showIncoming }}>
                                Show {merging === showIncoming ? 'Main' : review.branch.name} before {merging ? 'merge' : 'update'}
                            </button>
                        {/if}
                        <label class:chosen={checked.has(page.id)}>
                            <input type="checkbox" disabled={busy || stale || choosing || before !== 'ready' || after !== 'ready'}
                                checked={checked.has(page.id)}
                                onchange={event => event.currentTarget.checked ? checked.add(page.id) : checked.delete(page.id)} />
                            I checked these annotations against the changed background.
                        </label>
                    </div>
                {/if}
            {/key}
        </div>
    </div>
    <footer>
        <p>
            {#if stale}Refresh the review before continuing.
            {:else if empty}Keep at least one page to continue.
            {:else if failures.size}Check the failed preview before continuing.
            {:else if pending}Choose which changes to keep. Each choice records a new edit.
            {:else if unchecked}Check the background on every marked page.
            {:else if merging}Merge into Main and archive this branch.{review.branch.links.length ? ' Links to this branch will close.' : ''}
            {:else}Bring in the changes from Main. Your branch stays separate.
            {/if}
            {#if review.branch.retained} Unverified guest edits will stay separate.{/if}
        </p>
        <button class="wf-dialog-button flex items-center gap-2" disabled={busy} onclick={refresh}>
            <RefreshCw size={14} /> Refresh review
        </button>
        <button class="wf-dialog-button apply" disabled={!allowed} onclick={() => submit(choices, checked)}>
            {#if merging}<GitMerge size={15} /> Merge into Main{:else}Update branch{/if}
        </button>
    </footer>
{:else}
    <p class="mt-4" role="status">{merging ? 'No changes to merge.' : 'This branch is up to date with Main.'}</p>
{/if}

<style>
    .direction { display: flex; align-items: center; gap: 0.45rem; margin-bottom: 0.3rem; color: var(--gray-f); }
    .direction span { overflow-wrap: anywhere; }
    .direction :global(svg) { flex: none; }
    .comparison { display: grid; grid-template-columns: minmax(8rem, 11rem) minmax(0, 1fr); gap: 1rem; margin-block: 1rem; }
    nav { display: flex; flex-direction: column; align-items: stretch; gap: 0.25rem; max-height: 58dvh; overflow: auto; }
    .page { display: grid; gap: 0.1rem; text-align: left; padding: 0.55rem; border-radius: 7px; cursor: pointer; }
    .page:is(:hover, [aria-current]) { background: var(--gray-2); }
    .page[aria-current] { color: var(--blue); }
    .page span, h4 { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
    small { font-size: 0.75rem; color: var(--gray-8); }
    .previews { display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr); align-items: center; gap: 0.6rem; }
    section { display: flex; flex-direction: column; gap: 0.5rem; height: clamp(17rem, 54dvh, 39rem); }
    h4, legend { color: var(--gray-f); font-weight: 550; }
    fieldset { display: grid; grid-template-columns: 1fr 1fr; gap: 0.6rem; margin-top: 1rem; }
    legend { margin-bottom: 0.35rem; }
    label {
        display: flex; align-items: center; gap: 0.55rem; padding: 0.6rem; border: 1px solid var(--gray-3);
        border-radius: 7px; cursor: pointer; overflow-wrap: anywhere;
    }
    label.chosen { border-color: var(--blue); }
    .paper { display: grid; gap: 0.55rem; margin-top: 1rem; }
    .paper button { justify-self: start; }
    input { accent-color: var(--blue); }
    footer { display: flex; gap: 0.5rem; align-items: center; flex-wrap: wrap; }
    footer p { flex: 1 1 14rem; color: var(--gray-8); }
    button.apply { display: flex; align-items: center; gap: 0.4rem; background: var(--gray-f); color: var(--gray-0); }
    button.apply:enabled:hover { background: var(--gray-c); }
    @media (max-width: 730px) {
        .comparison { display: flex; flex-direction: column; }
        nav { flex-direction: row; }
        .page { max-width: 10rem; flex-shrink: 0; }
        .previews, fieldset { display: flex; flex-direction: column; }
        .previews :global(> svg) { display: none; }
        section { width: 100%; height: max(30dvh, 17rem); }
    }
</style>
