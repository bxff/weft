<script lang="ts">
    import { page } from '$app/stores'
    import { ChevronDown } from '@lucide/svelte'
    import { docNav } from '$lib/docs/nav'
    import SiteHeader from '$lib/components/SiteHeader.svelte'
    import SiteFooter from '$lib/components/SiteFooter.svelte'
    let { children } = $props()
    type TocItem = { title: string; url: string; depth: number }
    const toc = $derived((($page.data.toc ?? []) as TocItem[]).filter(item => item.depth === 2))

    let contents: HTMLDetailsElement
    let contentsToggle: HTMLElement
    function dismissContents(event: KeyboardEvent) {
        if (event.key === 'Escape' && contents.open) {
            contents.open = false
            contentsToggle.focus()
        }
    }
</script>

{#snippet docLinks()}
    {#each docNav as item (item.url)}
        <a
            href={item.url}
            class="wf-docs-navlink"
            class:is-active={$page.url.pathname === item.url || $page.url.pathname === item.child}
            aria-current={$page.url.pathname === item.url ? 'page' : $page.url.pathname === item.child ? 'location' : undefined}
            onclick={() => (contents.open = false)}
            onkeydown={dismissContents}
        >
            {item.title}
        </a>
    {/each}
{/snippet}

<div class="wf-docs-shell">
    <SiteHeader />

    <details class="wf-docs-compact-nav wf-content-column" bind:this={contents}>
        <summary class="wf-docs-nav-trigger" bind:this={contentsToggle} onkeydown={dismissContents}>
            Contents
            <ChevronDown size={15} strokeWidth={1.7} aria-hidden="true" />
        </summary>
        <nav class="wf-docs-compact-links" aria-label="Documentation">
            {@render docLinks()}
        </nav>
    </details>

    <div class="wf-docs-grid">
        <nav class="wf-docs-sidebar" aria-label="Documentation">
            {@render docLinks()}
        </nav>

        <article class="wf-docs-article wf-content-column">
            {@render children()}
        </article>

        {#if toc.length}
            <nav class="wf-docs-toc" aria-label="On this page">
                <span class="wf-docs-toc-title">On this page</span>
                {#each toc as t (t.url)}
                    <a href={t.url} class="wf-docs-toclink">{t.title}</a>
                {/each}
            </nav>
        {/if}
    </div>

    <SiteFooter />
</div>
