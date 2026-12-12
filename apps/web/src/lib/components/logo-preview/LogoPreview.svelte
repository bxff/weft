<script lang="ts">
    import type { Snippet } from 'svelte'

    let { setWordmark }: { setWordmark: (mark?: Snippet) => void } = $props()
    const finishes = ['Graphite', 'Silver ink', 'Smoked glass', 'Porcelain']
    const layouts = ['Label', 'Offset', 'Square', 'Original']
    let finish = $state('Graphite')
    let layout = $state('Label')
    let slug = $derived(finish.toLowerCase().replace(' ', '-'))
    // These URLs are served from source by Vite, never emitted as build assets.
    const icon = (size: number, id = slug) => `/src/lib/components/logo-preview/assets/${id}-${size}.png`

    $effect(() => {
        setWordmark(layout === 'Original' ? undefined : wordmark)
        return () => setWordmark()
    })
</script>

<svelte:head>
    <link rel="icon" type="image/png" sizes="16x16" href={icon(16)} />
    <link rel="icon" type="image/png" sizes="32x32" href={icon(32)} />
</svelte:head>

{#snippet wordmark()}
    {#if layout === 'Square'}
        <img src={icon(64)} width="38" height="38" alt="weft" />
    {:else}
        <span class="mark {slug}" class:label={layout === 'Label'} class:offset={layout === 'Offset'}>
            <span>we</span><span>ft</span>
        </span>
    {/if}
{/snippet}

<aside aria-label="Weft logo preview">
    <div class="options" role="group" aria-label="Header wordmark">
        {#each layouts as name}
            <button aria-pressed={layout === name} onclick={() => (layout = name)}>{name}</button>
        {/each}
    </div>
    <div class="finishes" role="group" aria-label="Logo finish">
        {#each finishes as name}
            <button aria-pressed={finish === name} onclick={() => (finish = name)}>
                <img src={icon(64, name.toLowerCase().replace(' ', '-'))} alt="" width="42" height="42" />
                {name}
            </button>
        {/each}
    </div>
    <div class="tab">
        <img src={icon(16)} width="16" height="16" alt="" />
        <span>weft.page</span>
        <small>{layout === 'Original' ? 'Favicon only' : 'Header + favicon'}</small>
    </div>
</aside>

<style>
    .mark {
        --face: linear-gradient(168deg, #494949, #252525 55%, #111);
        --ink: linear-gradient(#fff, #e9e8e5);
        display: inline-flex;
        vertical-align: top;
        align-items: center;
        height: 2.5rem;
        font-weight: 480;
        letter-spacing: -0.04em;
        color: #fafaf9;
    }
    .silver-ink {
        --face: linear-gradient(150deg, #454546, #101011 62%, #27272a);
        --ink: linear-gradient(#fff 20%, #c9c9cc 52%, white 77%, #e0e0e2);
    }
    .smoked-glass {
        --face: radial-gradient(ellipse at 70% -70%, #a1a1a3, transparent 70%),
            linear-gradient(166deg, #5a5a5d, #27272b 70%, #46464a);
        --ink: linear-gradient(#fff, #dddde5);
    }
    .porcelain {
        --face: linear-gradient(170deg, #fff, #f3f2ef 55%, #cfceca);
        --ink: linear-gradient(#353534, #111110);
        color: #191919;
    }
    .label {
        padding: 0 0.43em 0.04em 0.39em;
        border-radius: 0.56rem;
        background: var(--face);
        box-shadow: inset 0 0 0 1px #fff4, inset 0 1px 0 #fff6, 0 2px 5px #0002;
        font-size: 1.625rem;
    }
    .offset {
        font-size: 2rem;
        font-weight: 535;
        letter-spacing: -0.065em;
        color: #171717;
    }
    .offset span:first-child { transform: translateY(-0.09em); }
    .offset span:last-child { transform: translateY(0.09em); }
    @supports (background-clip: text) {
        .mark span { background: var(--ink); background-clip: text; color: transparent; }
        .offset span { background-image: var(--face); }
        .offset.porcelain span { background-image: var(--ink); }
    }
    aside {
        position: fixed;
        z-index: 20;
        right: 1rem;
        bottom: 1rem;
        width: min(26rem, calc(100% - 2rem));
        padding: 0.65rem;
        border: 1px solid #393939;
        border-radius: 1rem;
        background: #151515;
        box-shadow: 0 10px 36px #0005;
        color: #f5f5f5;
        font: 0.78rem/1.4 system-ui, sans-serif;
    }
    .options, .finishes {
        display: grid;
        grid-template-columns: repeat(4, minmax(0, 1fr));
        gap: 0.25rem;
    }
    button {
        display: grid;
        place-items: center;
        gap: 0.42rem;
        padding: 0.5rem 0;
        border-radius: 0.5rem;
        color: #bbb;
        cursor: pointer;
    }
    button:hover { color: white; background: #222; }
    button:focus-visible { outline: 2px solid white; }
    button[aria-pressed='true'] { background: #333; color: white; }
    .options { background: #090909; padding: 3px; border-radius: 0.65rem; }
    .finishes { margin-block: 0.6rem; font-size: clamp(0.66rem, 3vw, 0.75rem); }
    .finishes button[aria-pressed='true'] { box-shadow: inset 0 0 0 1px #888; background: #262626; }
    .tab {
        display: flex;
        align-items: center;
        gap: 0.5rem;
        padding: 0.6rem 0.45rem 0;
        border-top: 1px solid #333;
    }
    small { margin-left: auto; color: #aaa; font-size: 0.73rem; }
</style>
