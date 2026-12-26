<script lang="ts">
    import palette from '../../../bench/ink-parity/swatches.json'

    const renderers = [
        { id: 'paper-pro', name: 'Paper Pro', source: 'Tablet capture' },
        { id: 'weft', name: 'weft', source: 'Browser' },
        { id: 'librm_lines', name: 'librm_lines', source: 'C++ renderer', url: 'https://github.com/RedTTGMoss/librm_lines' },
        { id: 'rmc', name: 'rmc', source: 'SVG export', url: 'https://github.com/ricklupton/rmc' },
    ] as const
</script>

<section id="ink" aria-labelledby="ink-heading">
    <div class="stage">
        <table aria-label="Paper Pro ink comparison">
            <caption>Compared <time datetime="2026-12-27">27 Dec 2026</time> at 1× zoom</caption>
            <thead>
                <tr>
                    <th scope="col"><span class="sr-only">Renderer</span></th>
                    <th scope="col" title="Mechanical pencil">Pencil</th>
                    <th scope="col">Paintbrush</th>
                    <th scope="col">Palette</th>
                </tr>
            </thead>
            <tbody>
                {#each renderers as renderer (renderer.id)}
                    <tr>
                        <th scope="row">
                            {#if 'url' in renderer}
                                <a href={renderer.url}>{renderer.name}</a>
                            {:else}
                                {renderer.name}
                            {/if}
                            <small>{renderer.source}</small>
                        </th>
                        <td><img src="/ink/pencil-{renderer.id}.png" width="206" height="28" alt="" /></td>
                        <td><img src="/ink/brush-{renderer.id}.png" width="100" height="50" alt="" /></td>
                        <td>
                            <div class="swatches" role="img" aria-label="{renderer.name} marker, shader and highlighter colours">
                                {#each palette[renderer.id] as row}
                                    {#each row as colour}
                                        <span style:background-color={colour}></span>
                                    {/each}
                                {/each}
                            </div>
                        </td>
                    </tr>
                {/each}
            </tbody>
        </table>
    </div>
    <div class="copy">
        <h2 id="ink-heading">100% ink parity</h2>
        <p>
            Our private benchmark covers 2,205 checks. Across nine tools, weft’s reference
            renderer matched the Paper Pro pixel for pixel in 1,273 comparisons.
            The other 932 checks test how the page is positioned as you pan and zoom.
        </p>
        <p>
            We saved four colours in a .rm file and sampled the marker, shader and
            highlighter, from top to bottom. The red swatches are librm_lines’ fallback
            for unsupported highlighter colours.
        </p>
        <p>
            <a class="wf-link" href="https://www.youtube.com/watch?v=Td7UtBN4N20">Watch the pencil test</a>
            to see how pressure changes the grain. For typed text, we use openly licensed Noto fonts in place of the tablet’s fonts.
        </p>
        <a class="wf-link" href="/docs/ink-parity">Compare the renders &rarr;</a>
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
        container-type: inline-size;
        display: grid;
        place-items: center;
        aspect-ratio: 1.6;
        background: linear-gradient(to right, #b5c5d9, #dbe5f1 49%, #f4f8fc 84%, var(--gray-0));
    }
    table {
        width: 90%;
        table-layout: fixed;
        background: white;
        box-shadow: 0 2px 4px #141d2c12, 0 8px 24px #141d2c14;
        color: var(--gray-e);
        font-size: clamp(11px, 2.25cqw, 17px);
        line-height: 1.35;
    }
    caption {
        caption-side: bottom;
        background: white;
        border-top: 1px solid var(--gray-3);
        padding: 1.4cqw 3cqw;
        font-size: 0.82em;
        text-align: left;
        color: var(--gray-b);
    }
    th { font-weight: normal; }
    th:first-child { width: 25%; text-align: left; padding-left: 3cqw; }
    th:nth-child(2) { width: 30%; }
    th:nth-child(3) { width: 21%; }
    small { display: block; color: var(--gray-b); font-size: 0.78em; }
    th a:is(:hover, :focus-visible) { color: var(--blue); text-decoration: underline; }
    thead { color: var(--gray-b); font-size: 0.88em; }
    thead th { height: 6.4cqw; }
    tbody tr { height: 10.4cqw; border-top: 1px solid var(--gray-3); }
    img { display: block; width: 92%; height: auto; margin: auto; image-rendering: pixelated; }
    td:nth-child(3) img { width: 86%; }
    .swatches {
        display: grid;
        grid-template-columns: repeat(4, minmax(0, 1fr));
        gap: 0.42cqw 0.5cqw;
        width: 76%;
        margin: auto;
    }
    .swatches span { aspect-ratio: 2.15; border-radius: 0.55cqw; }
    h2 {
        color: var(--gray-f);
        font-size: clamp(1.25rem, 2vw, 1.625rem);
        line-height: 1.25;
        margin-bottom: 0.5rem;
    }
    p { margin-bottom: 1rem; }
    @media (max-width: 799px) {
        .stage {
            aspect-ratio: auto;
            background: linear-gradient(155deg, #c4d3e6, #e4ecf6 42%, var(--gray-0) 88%);
        }
        table { margin-block: 6cqw; }
    }
    @media (min-width: 800px) {
        section { grid-template-columns: 61% 39%; gap: 0; }
        .copy { padding-right: 5%; }
    }
    @container (max-width: 510px) {
        table { width: 92%; margin-block: 6cqw; font-size: clamp(10px, 3.1cqw, 14px); }
        th:first-child { width: 27%; padding-left: 1.6cqw; }
        th:nth-child(2) { width: 26%; }
        th:nth-child(3) { width: 22%; }
        thead th { height: 8cqw; }
        tbody tr { height: 12cqw; }
        small, caption { font-size: max(9px, 0.82em); }
        tbody th { padding-block: 0.8cqw; }
    }
    @container (max-width: 340px) {
        th:first-child { width: 32%; }
        th:nth-child(2) { width: 23%; }
    }
</style>
