<script lang="ts">
    import SiteHeader from '$lib/components/SiteHeader.svelte'
    import SiteFooter from '$lib/components/SiteFooter.svelte'
    import Article from '$lib/docs/Article.svelte'
    import type { PageData } from './$types'

    let { data }: { data: PageData } = $props()
</script>

<svelte:head>
    {#if data.posts}
        <meta name="description" content="Notes on building Weft, a browser editor for reMarkable notebooks." />
    {/if}
</svelte:head>

<div class="wf-docs-shell">
    <SiteHeader />
    <main class="wf-docs-article wf-content-column">
        {#if data.posts}
            <h1 class="wf-page-title">{data.title}</h1>
            {#each data.posts as post (post.slug)}
                <article>
                    <time datetime={post.date}>{post.dateLabel}</time>
                    <h2><a href={`/blog/${post.slug}`}>{post.title}</a></h2>
                    <p>{post.description}</p>
                </article>
            {/each}
        {:else}
            <article>
                <div class="byline">
                    <a href="/blog">← Blog</a>
                    <time datetime={data.published.date}>{data.published.dateLabel}</time>
                </div>
                <Article data={data.article} />
            </article>
        {/if}
    </main>
    <SiteFooter />
</div>

<style>
    article { margin-block: 1.5rem; }
    time { color: var(--gray-7); font-size: 0.875rem; }
    .byline { display: flex; flex-wrap: wrap; justify-content: space-between; margin-bottom: 1.25rem; }
    article h2 { margin-block: 0.4rem; font-size: 1.25rem; line-height: 1.35; }
    article p { margin-top: 0.5rem; }
    article + article { border-top: 1px solid var(--gray-2); padding-top: 1.5rem; }
</style>
