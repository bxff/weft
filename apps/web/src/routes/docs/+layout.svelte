<script lang="ts">
    import { page } from '$app/state'
    import { ChevronDown } from '@lucide/svelte'
    import { docNav } from '$lib/docs/nav'
    import SiteHeader from '$lib/components/SiteHeader.svelte'
    import SiteFooter from '$lib/components/SiteFooter.svelte'
    let { children } = $props()
    type TocItem = { title: string; url: string; depth: number }
    const toc = $derived((page.data.toc ?? []) as TocItem[])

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
    {#each docNav as group (group.title)}
        <section class="wf-docs-group">
            <h2>{group.title}</h2>
            {#each group.pages as item (item.url)}
                {@const active = page.url.pathname === item.url}
                {@const child = page.url.pathname === item.child}
                <a
                    href={item.url}
                    class="wf-docs-navlink"
                    class:is-active={active || child}
                    aria-current={active ? 'page' : child ? 'location' : undefined}
                    onclick={() => (contents.open = false)}
                    onkeydown={dismissContents}
                >
                    {item.title}
                </a>
            {/each}
        </section>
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

        <main class="wf-docs-article wf-content-column">
            {@render children()}
        </main>

        <nav class="wf-docs-toc" aria-label="On this page">
            <h2>On this page</h2>
            {#each toc as t (t.url)}
                <a href={t.url} class="wf-docs-toclink" class:subtopic={t.depth === 3}>{t.title}</a>
            {/each}
        </nav>
    </div>

    <SiteFooter />
</div>
