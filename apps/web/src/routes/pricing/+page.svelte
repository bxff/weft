<script lang="ts">
    import SiteHeader from '$lib/components/SiteHeader.svelte'
    import SiteFooter from '$lib/components/SiteFooter.svelte'
</script>

<svelte:head>
    <title>Pricing · Weft</title>
    <meta name="description" content="Use Weft's free hosted beta or run your own sync server." />
</svelte:head>

<div class="mx-auto grid min-h-screen max-w-[1280px] grid-rows-[auto_1fr_auto] gap-4 p-4">
    <SiteHeader />
    <main>
        <h1>Pricing</h1>
        <p class="intro">Use our sync server or bring your own.</p>

        <div class="plans">
            <section>
                <h2>Hosted beta</h2>
                <p class="price">Free <small>during beta</small></p>
                <p>Sync your tablet with the browser editor. We run the server. You can use it without a reMarkable Connect subscription.</p>
                <a class="wf-cta" href="/install">Set up Weft <span aria-hidden="true">→</span></a>
            </section>
            <section>
                <h2>Self-hosted</h2>
                <p class="price">Free <small>Weft source</small></p>
                <p>Run the sync server yourself. You cover hosting and storage. Public editor deployments also need a valid tldraw license key.</p>
                <a class="wf-link" href="https://github.com/bxff/weft/blob/main/SELFHOST.md">Read the self-hosting guide <span aria-hidden="true">→</span></a>
            </section>
        </div>
    </main>
    <SiteFooter />
</div>

<style>
    main { width: min(100%, 58rem); margin: clamp(2rem, 7vw, 6rem) auto; }
    h1 { font-size: clamp(2.8rem, 7vw, 5.5rem); letter-spacing: -.075em; line-height: 1.06; color: var(--white); }
    .intro { margin: 1rem 0 clamp(2rem, 5vw, 4rem); color: var(--gray-b); }
    .plans { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); border-block: 1px solid var(--gray-4); }
    section { display: flex; flex-direction: column; align-items: flex-start; padding: 2rem 2rem 2rem 0; }
    section + section { padding: 2rem 0 2rem 2rem; border-left: 1px solid var(--gray-4); }
    h2 { font-size: 1rem; color: var(--gray-e); }
    .price { color: var(--white); font-size: clamp(2rem, 4vw, 3rem); letter-spacing: -.065em; line-height: 1.1; margin: 1.5rem 0 .85rem; }
    small { font-size: .83rem; color: var(--gray-b); letter-spacing: normal; white-space: nowrap; }
    section > p:not(.price) { line-height: 1.65; margin: 0 0 2rem; }
    section > a { margin-top: auto; }
    @media (max-width: 640px) {
        .plans { grid-template-columns: 1fr; }
        section, section + section { padding: 1.5rem 0; }
        section + section { border-left: 0; border-top: 1px solid var(--gray-4); }
    }
</style>
