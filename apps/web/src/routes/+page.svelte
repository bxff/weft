<script lang="ts">
    import { onMount } from 'svelte'
    import { docsUrl } from '$lib/settings'
    import { currentUserLabel, clerkEnabled, signIn } from '$lib/auth'
    import SiteHeader from '$lib/components/SiteHeader.svelte'
    import SiteFooter from '$lib/components/SiteFooter.svelte'
    import heroManifest from '$lib/home-hero.json'

    const heroImage = heroManifest.at(-1)
    const heroSrcset = heroManifest.map(({ src, width }) => `${src} ${width}w`).join(', ')

    // Auth state for the in-body CTA (the header has its own copy).
    let userLabel = $state<string | null>(null)
    let ready = $state(false)

    onMount(() => {
        if (clerkEnabled()) {
            void currentUserLabel()
                .then((l) => (userLabel = l), () => (userLabel = null))
                .finally(() => (ready = true))
        } else {
            ready = true
        }
    })

    const showSignIn = $derived(ready && clerkEnabled() && !userLabel)
</script>

<div
    class="mx-auto grid size-full min-h-screen max-w-[1280px] grid-cols-1 grid-rows-[min-content_auto_min-content] gap-4 p-4"
>
    <SiteHeader />

    <!-- Main: single dense column, terminal-doc style -->
    <main>
        <div>
            <p class="my-4 first:mt-0 last:mb-0" style="color: var(--gray-e)">
                weft syncs reMarkable notebooks with a browser editor using the tablet&rsquo;s
                native notebook files. Handwriting, typed text, images and PDF annotations sync
                both ways. If you add strokes on both sides, weft merges them. You can restore
                an earlier version of a page.
            </p>

            <!-- Primary action: sign in (hosted). -->
            <p class="my-6">
                {#if userLabel}
                    <a href="/library" class="wf-cta">Open your notes</a>
                    <a href={docsUrl()} class="wf-link" style="margin-left: 1rem; display: inline-block; white-space: nowrap">Read the docs &rarr;</a>
                {:else if showSignIn}
                    <button type="button" class="wf-cta" onclick={() => void signIn()}>Sign in or sign up</button>
                    <a href={docsUrl()} class="wf-link" style="margin-left: 1rem; display: inline-block; white-space: nowrap">Read the docs &rarr;</a>
                {:else}
                    {#if ready}<a href="/library" class="wf-cta">Open your notes</a>{/if}
                    <a href={docsUrl()} class="wf-link" style:margin-left={ready ? '1rem' : undefined} style="display: inline-block; white-space: nowrap">Read the docs &rarr;</a>
                {/if}
                <a href="https://youtu.be/hZe5F_M9wms" class="wf-link" style="margin-left: 1rem; display: inline-block; white-space: nowrap">Demo &rarr;</a>
            </p>

            {#if heroImage}
                <img
                    class="my-6 block h-auto w-full"
                    src={heroImage.src}
                    srcset={heroSrcset}
                    sizes="(min-width: 1280px) 1248px, calc(100vw - 32px)"
                    width={heroImage.width}
                    height={heroImage.height}
                    alt="The same annotated notebook page on a reMarkable tablet and in the Weft browser editor."
                />
            {/if}

            <p class="my-4">
                <a href="/install" class="wf-link">Setup</a>: Paper Pro is supported; reMarkable 1 and 2
                are experimental. Back up your notes first: turning on Developer Mode factory-resets
                the Paper Pro. weft replaces reMarkable Cloud sync while installed, so new edits
                won&rsquo;t appear in reMarkable&rsquo;s apps.
            </p>

            <section id="pricing" aria-labelledby="pricing-heading" class="my-8">
                <h2 id="pricing-heading" class="text-xl text-[var(--gray-e)]">Pricing</h2>
                <p class="mt-2 mb-4">The hosted beta is free and doesn&rsquo;t require reMarkable Connect. These plans are for launch, with prices in USD.</p>

                <div class="pricing-stack">
                    <article class="plan free">
                        <div>
                            <h3>Weft</h3>
                            <p class="price">Free</p>
                            <p class="price-note">No card required</p>
                        </div>
                        <div class="plan-description">
                            <p>Notebooks and PDFs opened and synced in the past 50 days stay ready in your browser within your storage allowance. Bring older files back when your tablet is online.</p>
                            <a class="wf-link" href="/install">Try the free beta &rarr;</a>
                        </div>
                    </article>
                    <article class="plan plus">
                        <div>
                            <h3>Weft+</h3>
                            <p class="price">$3.99<span> / month</span></p>
                            <p class="price-note">or $39.99/year, billed upfront</p>
                        </div>
                        <div class="plan-description">
                            <p>Keep your whole library ready to edit in the browser, even with your tablet off. Includes a larger storage allowance and no inactivity cutoff.</p>
                        </div>
                    </article>
                    <article class="plan enterprise">
                        <div>
                            <h3>Enterprise</h3>
                            <p class="price">Custom</p>
                        </div>
                        <div class="plan-description">
                            <p>Tell us about your organization and how you want to use Weft.</p>
                            <a class="wf-link" href="mailto:musaab.khan@protonmail.com?subject=Weft%20Enterprise">Contact us &rarr;</a>
                        </div>
                    </article>
                </div>

                <p class="mt-4">
                    Weft is open source. If you
                    <a href="https://github.com/bxff/weft/blob/main/SELFHOST.md" class="wf-link">self-host</a>,
                    you cover hosting and storage. Public editor deployments also need a valid tldraw license key.
                </p>
            </section>
        </div>
    </main>

    <SiteFooter />
</div>

<style>
    .pricing-stack {
        position: relative;
        isolation: isolate;
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        overflow: hidden;
        padding: clamp(.875rem, 2.5vw, 2.25rem);
        border: 1px solid #243246;
        border-radius: 12px;
        background: linear-gradient(142deg, #010309, #0d1420 48%, #3c516d);
    }
    .pricing-stack::before {
        position: absolute;
        z-index: -1;
        inset: 0;
        background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='180' height='180'%3E%3Cfilter id='grain'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.56' numOctaves='2' seed='17' stitchTiles='stitch'/%3E%3C/filter%3E%3Cpath d='M0 0h180v180H0z' filter='url(%23grain)'/%3E%3C/svg%3E");
        mix-blend-mode: overlay;
        opacity: .17;
        pointer-events: none;
        content: '';
    }
    .plan {
        position: relative;
        display: flex;
        flex-direction: column;
        gap: 1.125rem;
        padding: clamp(1.125rem, 2.6vw, 2rem);
        border: 1px solid #46546a;
        border-radius: 13px;
        background: #121b28;
        color: #b8c3d3;
        box-shadow: inset 0 0 0 3px #829bb117, 4px 8px 18px #01030952;
    }
    .plan + .plan {
        margin-left: -.75rem;
        padding-left: calc(clamp(1.125rem, 2.6vw, 2rem) + .75rem);
    }
    .free { z-index: 2; }
    .plus {
        z-index: 1;
        margin-top: .75rem;
        border-color: #657e9c;
        background: #19263a;
    }
    .enterprise { margin-top: 1.5rem; background: #152031; }
    .plan h3 { color: #e1e9f4; }
    .price { margin-top: .45rem; font-size: 1.9rem; line-height: 1.2; color: var(--gray-f); }
    .price span, .price-note { font-size: .875rem; color: #aebcd0; }
    .price-note { margin-top: .4rem; }
    .plan-description {
        display: flex;
        flex: 1;
        flex-direction: column;
        align-items: flex-start;
        gap: 1rem;
    }
    .plan a {
        margin-top: auto;
        color: #93bdff;
    }
    @media (max-width: 790px) {
        .pricing-stack { grid-template-columns: minmax(0, 1fr); }
        .plan + .plan {
            margin-top: -.35rem;
            margin-left: 0;
            padding-left: clamp(1.125rem, 2.6vw, 2rem);
        }
        .free { margin-right: .75rem; }
        .plan.plus { margin-inline: .375rem; }
        .plan.enterprise { margin-left: .75rem; }
    }
</style>
