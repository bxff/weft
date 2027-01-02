<script lang="ts">
    import type { RenderedDoc } from './render'
    let { data }: { data: RenderedDoc } = $props()

    let article: HTMLDivElement
    $effect(() => {
        if (!data.html || typeof IntersectionObserver === 'undefined') return
        const observer = new IntersectionObserver(entries => {
            for (const entry of entries) {
                if (entry.intersectionRatio < 0.25) continue
                entry.target.classList.add('in-view')
                observer.unobserve(entry.target)
            }
        }, { threshold: 0.25 })
        for (const figure of article.querySelectorAll('.wf-figure')) observer.observe(figure)
        return () => observer.disconnect()
    })
</script>

<svelte:head>
    {#if data.description}<meta name="description" content={data.description} />{/if}
</svelte:head>

<h1 class="wf-page-title">{data.title}</h1>
<div bind:this={article}>
    {#each data.html.split(/<!-- sync-chart:(usb|display|browser) -->/) as part, i}
        {#if i % 2}
            {#await import('./SyncTraces.svelte')}
                <p>Loading measurements…</p>
            {:then module}
                <module.default kind={part} />
            {:catch}
                <p>The interactive chart could not load.</p>
            {/await}
        {:else}
            <div class="wf-article-body">
                <!-- eslint-disable-next-line svelte/no-at-html-tags (build-time rendered markdown) -->
                {@html part}
            </div>
        {/if}
    {/each}
</div>
