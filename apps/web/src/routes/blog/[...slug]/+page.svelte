<script lang="ts">
    import SiteHeader from '$lib/components/SiteHeader.svelte'
    import SiteFooter from '$lib/components/SiteFooter.svelte'
    import Article from '$lib/docs/Article.svelte'
    import type { PageData } from './$types'

    let { data }: { data: PageData } = $props()
</script>

<svelte:head>
    {#if data.posts}
        <meta name="description" content={data.description} />
    {/if}
</svelte:head>

<div class="wf-docs-shell">
    <SiteHeader />
    <main class="wf-docs-article wf-content-column">
        {#if data.posts}
            <h1 class="wf-page-title">{data.title}</h1>
            {#each data.posts as post (post.slug)}
                <article class="post">
                    <a href={`/blog/${post.slug}`} class="cover">
                        <img src={post.cover.src} alt="" width="1200" height="420" />
                        <h2>{post.title}</h2>
                    </a>
                    <p>{post.description}</p>
                    <time datetime={post.date}>{post.dateLabel}</time>
                </article>
            {/each}
        {:else}
            <article>
                <div class="byline">
                    <a href="/blog">← Blog</a>
                    <time datetime={data.published.date}>{data.published.dateLabel}</time>
                </div>
                <img class="front" src={data.published.cover.src} alt={data.published.cover.alt} width="1200" height="420" />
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
    .cover { display: block; color: var(--gray-f); text-decoration: none; }
    img { width: 100%; height: auto; border-radius: 0.375rem; display: block; }
    .front { margin-bottom: 1.75rem; }
    .post { margin-block: 2rem 3.5rem; }
    .post h2, article :global(h1) { text-wrap: balance; }
    .post h2 { margin-block: 1.1rem 0.45rem; font-size: clamp(1.125rem, 4vw, 1.35rem); line-height: 1.35; font-weight: 500; }
    .post .cover:is(:hover, :focus-visible) h2 { color: var(--blue); }
    .post p { margin: 0 0 0.45rem; line-height: 1.55; color: var(--gray-b); }
    .post time { display: block; }
</style>
