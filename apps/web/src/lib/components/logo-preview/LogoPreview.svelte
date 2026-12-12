<script lang="ts">
    import graphite16 from './assets/graphite-16.png?no-inline'
    import graphite32 from './assets/graphite-32.png?no-inline'
    import graphite64 from './assets/graphite-64.png?no-inline'
    import silverink16 from './assets/silver-ink-16.png?no-inline'
    import silverink32 from './assets/silver-ink-32.png?no-inline'
    import silverink64 from './assets/silver-ink-64.png?no-inline'
    import smokedglass16 from './assets/smoked-glass-16.png?no-inline'
    import smokedglass32 from './assets/smoked-glass-32.png?no-inline'
    import smokedglass64 from './assets/smoked-glass-64.png?no-inline'
    import porcelain16 from './assets/porcelain-16.png?no-inline'
    import porcelain32 from './assets/porcelain-32.png?no-inline'
    import porcelain64 from './assets/porcelain-64.png?no-inline'
    let { setHeaderIcon }: { setHeaderIcon: (url: string | undefined) => void } = $props()
    const finishes = [
        { name: 'Graphite', small: graphite16, medium: graphite32, large: graphite64 },
        { name: 'Silver ink', small: silverink16, medium: silverink32, large: silverink64 },
        { name: 'Smoked glass', small: smokedglass16, medium: smokedglass32, large: smokedglass64 },
        { name: 'Porcelain', small: porcelain16, medium: porcelain32, large: porcelain64 },
    ]
    let index = $state(0)
    let showInHeader = $state(false)
    let selected = $derived(finishes[index] ?? finishes[0]!)

    $effect(() => {
        setHeaderIcon(showInHeader ? selected.medium : undefined)
        return () => setHeaderIcon(undefined)
    })
</script>

<svelte:head>
    <link rel="icon" type="image/png" sizes="16x16" href={selected.small} />
    <link rel="icon" type="image/png" sizes="32x32" href={selected.medium} />
</svelte:head>

<aside class="logo-preview" aria-label="Weft logo preview">
    <div class="preview-header">
        <span>Logo preview <small>Local only</small></span>
        <label><input type="checkbox" bind:checked={showInHeader} /> Also show in header</label>
    </div>
    <div class="finishes" role="group" aria-label="Icon finish">
        {#each finishes as finish, i (finish.name)}
            <button type="button" aria-pressed={index === i} onclick={() => (index = i)}>
                <img src={finish.large} alt="" width="48" height="48" />
                {finish.name}
            </button>
        {/each}
    </div>
    <div class="sizes">
        <span>Active tab: {selected.name}</span>
        <span><img src={selected.small} alt="" width="16" height="16" /> 16 px</span>
        <span><img src={selected.medium} alt="" width="32" height="32" /> 32 px</span>
        <span><img src={selected.large} alt="" width="64" height="64" /> 64 px</span>
    </div>
</aside>

<style>
    .logo-preview {
        position: fixed;
        z-index: 20;
        right: 1rem;
        bottom: 1rem;
        width: min(31rem, calc(100% - 2rem));
        padding: 0.85rem;
        border: 1px solid #4b4b4b;
        border-radius: 0.85rem;
        background: #131313;
        box-shadow: 0 10px 34px #0008;
        color: #eee;
        font-size: 0.78rem;
    }
    .preview-header, .sizes {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 0.5rem;
    }
    .preview-header small { margin-left: 0.35rem; color: #aaa; }
    .preview-header label { display: inline-flex; align-items: center; gap: 0.4rem; }
    .finishes {
        display: grid;
        grid-template-columns: repeat(4, minmax(0, 1fr));
        gap: 0.35rem;
        margin-block: 0.65rem;
    }
    .finishes button {
        display: grid;
        justify-items: center;
        gap: 0.35rem;
        min-width: 0;
        padding: 0.45rem 0.15rem;
        border: 1px solid #333;
        border-radius: 0.5rem;
        text-align: center;
        cursor: pointer;
    }
    .finishes button[aria-pressed='true'] { border-color: #dedede; background: #292929; }
    .finishes button:focus-visible, input:focus-visible {
        outline: 2px solid #fff;
        outline-offset: 2px;
    }
    .sizes { min-height: 64px; color: #c3c3c3; }
    .sizes span { display: inline-flex; align-items: center; gap: 0.25rem; }
</style>
