<script lang="ts">
    import { LaptopMinimal } from '@lucide/svelte'
    import library from './mac-library.webp'
    import desktop from './remarkable-desktop.png'
</script>

<section id="mac" aria-labelledby="mac-heading">
    <div class="stage">
        <img class="source" src={desktop} width="256" height="256" loading="lazy" alt="" />
        <svg class="arrow" viewBox="0 0 100 140" fill="none" stroke="currentColor"
            stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M13 4C5 78 28 116 94 115 M73 96Q81 107 94 115Q82 120 71 131" />
        </svg>
        <img class="library" src={library} width="2000" height="1252" loading="lazy"
            alt="Notebooks and PDFs from the reMarkable desktop app open in Weft in Safari." />
    </div>
    <div class="copy">
        <h2 id="mac-heading">Try Weft without Developer Mode</h2>
        <p>
            Open a notebook or PDF from the reMarkable desktop app.
            There’s nothing to install on your tablet, and you don’t need a Weft account.
        </p>
        <p>
            Your drawing stays on your Mac until you send the page back.
            This macOS preview syncs both ways, but it isn’t live.
        </p>
        <a class="wf-cta" href="/docs/mac">
            <LaptopMinimal size={17} strokeWidth={1.6} aria-hidden="true" />Try Weft on Mac
        </a>
    </div>
</section>

<style>
    section {
        display: grid;
        align-items: center;
        gap: 1rem;
        margin-block: clamp(2.5rem, 5vw, 4.5rem);
        scroll-margin-top: 12vh;
    }
    .stage {
        position: relative;
        overflow: hidden;
        aspect-ratio: 1.8;
        background: linear-gradient(to right, #b5c5d9, #dbe5f1 49%, #f4f8fc 84%, var(--gray-0));
    }
    img, .arrow { position: absolute; height: auto; }
    .source {
        width: 14%;
        left: 2%;
        top: 12%;
        filter: drop-shadow(0 3px 4px #20314922);
    }
    .arrow { width: 10%; left: 7.7%; top: 39%; color: #263448; }
    .library {
        width: 76%;
        left: 20%;
        top: 20%;
        border-radius: 1% 1% 0 0;
        box-shadow: 0 0 0 1px #18233222, 0 10px 26px -6px #20314930;
    }
    h2 {
        color: var(--gray-f);
        font-size: clamp(1.25rem, 2vw, 1.625rem);
        line-height: 1.25;
        margin-bottom: 0.5rem;
        text-wrap: balance;
    }
    p { margin-bottom: 1rem; }
    .wf-cta { display: inline-flex; align-items: center; gap: 0.5rem; }
    @media (min-width: 800px) {
        section { grid-template-columns: 61% 39%; gap: 0; }
        .copy { padding-right: 5%; }
    }
</style>
