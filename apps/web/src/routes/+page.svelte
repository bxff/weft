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

                <div class="grid gap-3 md:grid-cols-3">
                    <article class="plan">
                        <h3>Weft</h3>
                        <p class="price">Free</p>
                        <p class="price-note">No card required</p>
                        <p>Notebooks and PDFs opened and synced in the past 50 days stay ready in your browser within your storage allowance. Bring older files back when your tablet is online.</p>
                        <a class="wf-link" href="/install">Try the free beta &rarr;</a>
                    </article>
                    <article class="plan" style="border-top-color: var(--blue)">
                        <h3>Weft+</h3>
                        <p class="price">$3.99<span> / month</span></p>
                        <p class="price-note">or $39.99/year, billed upfront</p>
                        <p>Keep your whole library ready to edit in the browser, even with your tablet off. Includes a larger storage allowance and no inactivity cutoff.</p>
                    </article>
                    <article class="plan">
                        <h3>Enterprise</h3>
                        <p class="price">Custom</p>
                        <p>Tell us about your organization and how you want to use Weft.</p>
                        <a class="wf-link" href="mailto:musaab.khan@protonmail.com?subject=Weft%20Enterprise">Contact us &rarr;</a>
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
    .plan {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: .9rem;
        padding: 1.25rem;
        border: 1px solid var(--gray-3);
        background: var(--gray-1);
    }
    .plan h3 { color: var(--gray-e); }
    .price { font-size: 1.9rem; line-height: 1.1; color: var(--gray-f); }
    .price span, .price-note { font-size: .875rem; color: var(--gray-b); }
    .price-note { margin-top: -.55rem; }
    .plan a { margin-top: auto; padding-top: .35rem; }
</style>
