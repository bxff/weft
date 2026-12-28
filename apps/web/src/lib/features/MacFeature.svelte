<script lang="ts">
    import library from './mac-library.webp'
</script>

<section id="mac" aria-labelledby="mac-heading">
    <div class="stage">
        <img src={library} width="1728" height="1590" loading="lazy"
            alt="Weft in Safari showing a folder, notebooks and PDFs downloaded on this Mac." />
    </div>
    <div class="copy">
        <h2 id="mac-heading">Your reMarkable notes on Mac</h2>
        <p>
            Try the editor with notebooks and PDFs you’ve downloaded in the reMarkable
            desktop app. You don’t need a Weft account or Developer Mode on your tablet.
        </p>
        <p>
            This macOS preview syncs both ways, but it isn’t live. To send a drawing back,
            quit reMarkable, choose <strong>Send page</strong> in Weft, then reopen
            reMarkable and choose <strong>Check sync</strong>.
        </p>
        <a class="wf-cta" href="/docs/mac">Try Weft on Mac</a>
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
        aspect-ratio: 1.6;
        background: linear-gradient(to right, #b5c5d9, #dbe5f1 49%, #f4f8fc 84%, var(--gray-0));
    }
    img {
        position: absolute;
        width: 86%;
        height: auto;
        left: 7%;
        top: 11%;
        border-radius: 1.2% 1.2% 0 0;
        box-shadow: 0 0 0 1px #18233222, 0 10px 26px -6px #20314930;
    }
    h2 {
        color: var(--gray-f);
        font-size: clamp(1.25rem, 2vw, 1.625rem);
        line-height: 1.25;
        margin-bottom: 0.5rem;
    }
    p { margin-bottom: 1rem; }
    strong { color: var(--gray-e); font-weight: 500; white-space: nowrap; }
    @media (min-width: 800px) {
        section { grid-template-columns: 61% 39%; gap: 0; }
        .copy { padding-right: 5%; }
    }
</style>
