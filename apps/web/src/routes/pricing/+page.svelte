<script lang="ts">
    import SiteHeader from '$lib/components/SiteHeader.svelte'
    import SiteFooter from '$lib/components/SiteFooter.svelte'
    import hero from '$lib/home-hero.json'

    const image = hero.find(({ width }) => width === 1440) ?? hero[0]
    const sources = hero.map(({ src, width }) => `${src} ${width}w`).join(', ')
</script>

<svelte:head>
    <title>Pricing · Weft</title>
    <meta name="description" content="Weft is free during the hosted beta. You can also run your own server." />
</svelte:head>

<div class="mx-auto grid min-h-screen max-w-[1280px] grid-rows-[auto_1fr_auto] gap-4 p-4">
    <SiteHeader />
    <main>
        <h1>Pricing</h1>

        <section class="hosted" aria-labelledby="hosted-title">
            <div class="hosted-copy">
                <h2 id="hosted-title">Hosted beta</h2>
                <p class="price">$0 <span>during beta</span></p>
                <p class="description">Write on your reMarkable. Open the same notebook in your browser. Weft takes care of sync and hosting.</p>
                <p class="connect">No reMarkable Connect subscription required.</p>
                <a class="setup" href="/install">Set up Weft <span aria-hidden="true">→</span></a>
            </div>
            {#if image}
                <figure>
                    <img src={image.src} srcset={sources} sizes="(min-width: 1100px) 680px, (min-width: 800px) 57vw, 100vw"
                        width={image.width} height={image.height}
                        alt="The same annotated graph open on a reMarkable tablet and in Weft’s browser editor." />
                    <figcaption><span>On the tablet</span><span>In the browser</span></figcaption>
                </figure>
            {/if}
        </section>

        <section class="self-hosted" aria-labelledby="self-title">
            <div>
                <h2 id="self-title">Self-hosted</h2>
                <a class="wf-link" href="https://github.com/bxff/weft/blob/main/SELFHOST.md">Self-hosting guide <span aria-hidden="true">↗</span></a>
            </div>
            <p>The Weft source is free. Run your own server and cover hosting and storage. Public editor deployments also need a valid tldraw license key.</p>
        </section>
    </main>
    <SiteFooter />
</div>

<style>
    main {
        width: min(100%, 68rem);
        margin: clamp(1.5rem, 5vw, 3.5rem) auto;
    }
    h1 {
        margin: 0 0 1.35rem;
        color: var(--gray-e);
        font-size: 1.5rem;
        font-weight: 500;
        letter-spacing: -.055em;
    }
    .hosted {
        display: grid;
        grid-template-columns: minmax(15rem, 0.85fr) minmax(0, 1.6fr);
        align-items: center;
        gap: clamp(1rem, 4vw, 3rem);
        padding: clamp(1.25rem, 3.2vw, 2.5rem);
        background: #f0eee8;
        color: #242526;
    }
    h2 { margin: 0; font-size: 1.05rem; font-weight: 600; letter-spacing: -.035em; }
    .price { display: flex; align-items: baseline; gap: .7rem; margin: .85rem 0 1.2rem; font-size: clamp(3.1rem, 5vw, 4.4rem); font-weight: 500; line-height: 1; letter-spacing: -.09em; }
    .price span { color: #56554f; font-size: .85rem; font-weight: 400; letter-spacing: normal; }
    .description, .connect, .self-hosted p { line-height: 1.6; }
    .description { font-size: .93rem; max-width: 35ch; }
    .connect { color: #55544e; font-size: .78rem; max-width: 34ch; margin-top: .7rem; }
    .setup { display: inline-flex; align-items: center; gap: 1.2rem; padding: .55rem .9rem; margin-top: 1.4rem; color: white; background: #242526; font-size: .85rem; }
    .setup:hover { background: #414246; }
    .setup:focus-visible, .wf-link:focus-visible { outline: 2px solid var(--blue); outline-offset: 4px; }
    figure { min-width: 0; margin: 0; }
    img { display: block; width: 100%; height: auto; }
    figcaption { display: grid; grid-template-columns: 55fr 45fr; padding-top: .55rem; font-size: .71rem; color: #585751; }
    .self-hosted { display: grid; grid-template-columns: minmax(13rem, .85fr) minmax(0, 1.6fr); gap: clamp(1rem, 4vw, 3rem); align-items: start; padding: 1.75rem clamp(1.25rem, 3.2vw, 2.5rem); border-bottom: 1px solid var(--gray-3); }
    .self-hosted h2 { margin-bottom: .5rem; color: var(--gray-e); }
    .self-hosted .wf-link { font-size: .83rem; }
    .self-hosted p { max-width: 56ch; color: var(--gray-b); font-size: .9rem; }
    @media (max-width: 799px) {
        .hosted, .self-hosted { grid-template-columns: 1fr; gap: 1.3rem; }
        .description, .connect { max-width: 54ch; }
        .self-hosted { padding-inline: 0; gap: .75rem; }
        .self-hosted > div { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; column-gap: 1rem; }
        .self-hosted h2 { margin: 0; }
    }
</style>
