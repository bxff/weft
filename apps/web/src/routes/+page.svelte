<script lang="ts">
    import { onMount } from 'svelte'
    import { apiBase, docsUrl } from '$lib/settings'
    import { currentUserLabel, clerkEnabled, signIn } from '$lib/auth'
    import SiteHeader from '$lib/components/SiteHeader.svelte'
    import SiteFooter from '$lib/components/SiteFooter.svelte'
    import heroManifest from '$lib/home-hero.json'

    const heroImage = heroManifest.at(-1)
    const heroSrcset = heroManifest.map(({ src, width }) => `${src} ${width}w`).join(', ')

    let userLabel = $state<string | null>(null)
    let ready = $state(false)
    let checkout = $state(false)

    onMount(() => {
        if (clerkEnabled()) {
            void fetch(apiBase() + '/api/health', { credentials: 'omit', redirect: 'error' })
                .then(r => r.ok && r.json()).then(data => checkout = data?.creemCheckout === true).catch(() => {})
            void currentUserLabel()
                .then((l) => (userLabel = l), () => (userLabel = null))
                .finally(() => (ready = true))
        } else {
            ready = true
        }
    })

    const showSignIn = $derived(ready && clerkEnabled() && !userLabel)
</script>

<div class="wf-home min-h-screen">
    <div
        class="mx-auto grid size-full min-h-screen max-w-[1280px] grid-cols-1 grid-rows-[min-content_auto_min-content] gap-4 p-4"
    >
        <div class="home-header">
            <SiteHeader {ready} {showSignIn} />
        </div>

        <main>
            <div>
                <p class="my-4 first:mt-0 last:mb-0" style="color: var(--gray-e)">
                    weft syncs reMarkable notebooks with a browser editor using the tablet&rsquo;s
                    native notebook files. Your browser and tablet merge edits and encrypt them
                    before upload. Keep your recovery key to reopen your notes and restore earlier
                    versions of a page.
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
                    <a href="/install" class="wf-link">Set up a Paper Pro</a> or try experimental support for reMarkable 1 and 2.
                    Back up your notes first. Enabling Developer Mode erases the Paper Pro. The standard setup pauses reMarkable Cloud sync. Optional
                    <a class="wf-link" href="/docs/paired-sync">paired sync</a> gives reMarkable&rsquo;s
                    service a separate readable copy on Paper Pro.
                </p>

                <p class="my-4">
                    The hosted beta doesn&rsquo;t require reMarkable Connect.
                    The code is open source if you&rsquo;d rather run it yourself.
                </p>

                <section id="pricing" aria-labelledby="pricing-heading" class="my-8">
                    <h2 id="pricing-heading" class="mb-2 text-xl text-[var(--gray-f)]">Pricing</h2>
                    <p class="mb-5">Start free. Upgrade anytime in Settings.</p>
                    <div class="pricing-stack">
                        <article class="plan free">
                            <h3>Weft</h3>
                            <p class="price">Free</p>
                            <p>Sync your reMarkable notebooks and PDFs with the browser.</p>
                            <a class="wf-cta" href="/install">Start free</a>
                        </article>
                        <article class="plan plus">
                            <h3>Weft+</h3>
                            <p class="price">US$3.99 <span>/ month</span></p>
                            <p class="plan-note">or US$39.99 per year</p>
                            <p>Keep your whole library in sync with more storage and no 50-day limit.</p>
                            {#if checkout}<a class="wf-cta" href="/settings#weft-plus">Upgrade to Weft+</a>{/if}
                        </article>
                        <article class="plan organizations">
                            <h3>Organizations</h3>
                            <p>Ask about using Weft in your organization.</p>
                            <a class="wf-cta" href="mailto:musaab.khan@protonmail.com?subject=Weft%20for%20organizations">Contact us</a>
                        </article>
                    </div>
                </section>
            </div>
        </main>

        <SiteFooter />
    </div>
</div>

<style>
    .home-header { display: contents; }

    @supports (-webkit-touch-callout: none) {
        @media (display-mode: standalone) and (max-width: 960px) {
            /* iOS samples a solid, viewport-wide top edge to avoid blurring the navigation. */
            .home-header {
                display: block;
                position: sticky;
                top: 0;
                z-index: 10;
                /* Put the row's existing gap inside the sticky surface. */
                margin: -1rem;
                padding: max(1rem, env(safe-area-inset-top)) 1rem 1rem;
                background-color: var(--wf-light-surface);
            }
        }
    }


    .pricing-stack {
        --overlap: 0.75rem;
        display: flex;
        isolation: isolate;
    }
    .plan {
        display: flex;
        flex: 0 0 calc((100% + 2 * var(--overlap)) / 3);
        flex-direction: column;
        align-items: flex-start;
        gap: 0.75rem;
        min-width: 0;
        padding: clamp(1.125rem, 2.5vw, 1.75rem);
        border: 1px solid var(--gray-3);
        border-radius: 12px;
        background: var(--gray-1);
        box-shadow: 2px 0 5px #141d2c0b;
    }
    .plan + .plan {
        margin-inline-start: calc(-1 * var(--overlap));
        padding-inline-start: calc(clamp(1.125rem, 2.5vw, 1.75rem) + var(--overlap));
    }
    .free { z-index: 2; }
    .plus {
        z-index: 1;
        background: color-mix(in srgb, var(--gray-1), var(--blue) 7%);
    }
    .organizations { background: color-mix(in srgb, var(--gray-1), var(--blue) 3%); }
    .plan h3 { color: var(--gray-f); font-weight: 600; }
    .price { font-size: clamp(1.5rem, 2.6vw, 2rem); line-height: 1.15; color: var(--gray-f); }
    .price span, .plan-note { font-size: 0.875rem; }
    .plan a { margin-top: auto; }
    @media (max-width: 790px) {
        .pricing-stack { flex-direction: column; }
        .plan { flex: auto; }
        .plan + .plan {
            margin-inline-start: 0;
            margin-block-start: calc(-1 * var(--overlap));
            padding-block-start: calc(1.125rem + var(--overlap));
            padding-inline-start: 1.125rem;
        }
    }
</style>
