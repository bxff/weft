<script lang="ts">
    import PaperProSetupFigure, { type SetupScreen } from './PaperProSetupFigure.svelte'

    type Slide =
        | { screen: SetupScreen; caption: string }
        | { caption: string; instruction: string; warning?: string }
    let { label, slides }: { label: string; slides: readonly [Slide, Slide, ...Slide[]] } = $props()
    let position = $state(0)
    const slide = $derived(slides[position]!)
</script>

{#snippet controls()}
    <div class="setup-tour-nav">
        <span class="sr-only" aria-live="polite">Screen {position + 1} of {slides.length}. {slide.caption}</span>
        <button type="button" aria-label="Back" aria-disabled={position === 0} title="Previous screen" onclick={() => {
            if (position > 0) position -= 1
        }}>
            <svg width="14" height="14" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                <path d="m12 5-5 5 5 5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
        </button>
        <div class="setup-tour-progress" aria-hidden="true">
            {#each slides as _, index}
                <span class:current={position === index}></span>
            {/each}
        </div>
        <button type="button" aria-label="Next" aria-disabled={position === slides.length - 1} title="Next screen" onclick={() => {
            if (position < slides.length - 1) position += 1
        }}>
            <svg width="14" height="14" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                <path d="m8 5 5 5-5 5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
        </button>
    </div>
{/snippet}

<div class="setup-tour" role="group" aria-label={label}>
    {#if 'screen' in slide}
        <PaperProSetupFigure screen={slide.screen} caption={slide.caption} {controls} />
    {:else}
        <div class="setup-tour-step">
            <div class="setup-tour-heading">
                <h4>{slide.caption}</h4>
                {@render controls()}
            </div>
            <p>{slide.instruction}</p>
            {#if slide.warning}<p class="setup-tour-warning"><strong>{slide.warning}</strong></p>{/if}
        </div>
    {/if}
</div>

<style>
    .setup-tour { margin-bottom: 0.6rem; }
    .setup-tour :global(.paper-pro-setup) { margin-bottom: 0; }
    .setup-tour-step { margin-block: 1.1rem; }
    .setup-tour-heading { display: grid; grid-template-columns: 1fr auto; align-items: start; }
    .setup-tour-step h4 { color: var(--gray-f); font-weight: 600; }
    .setup-tour-step p { margin-top: 0.35rem; }
    .setup-tour-warning { color: var(--red); }
    .setup-tour-nav {
        display: flex;
        /* Align the icon centers to the first line, keeping the 44px hit areas. */
        height: 1lh;
        justify-content: flex-end;
        align-items: center;
        color: var(--gray-7);
    }
    .setup-tour-progress { display: flex; align-items: center; gap: 3px; }
    .setup-tour-progress span { width: 3px; height: 3px; border-radius: 50%; background: var(--gray-5); }
    .setup-tour-progress span.current { background: var(--gray-f); }
    .setup-tour-nav button {
        display: grid;
        place-items: center;
        width: 44px;
        height: 44px;
        cursor: pointer;
    }
    .setup-tour-nav button:hover { color: var(--gray-f); }
    .setup-tour-nav button[aria-disabled="true"] { cursor: default; opacity: 0.35; }
    .setup-tour-nav button:focus-visible { outline: 1px solid var(--blue); outline-offset: -6px; }
</style>
