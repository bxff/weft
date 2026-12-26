<script lang="ts">
    // Base64 excerpt from an encrypted save of the Optics demo notebook.
    const ciphertext = 'AXfmguvVxM4RqNHEsxpfrlAiMesafZGQ0pdg+bS2BkFcfu/vJkA0qktcSybWIvn1qRUfVUWSaPhaatF/zptk'
</script>

<section id="sync" aria-labelledby="sync-heading">
    <div class="stage">
        <svg xmlns="http://www.w3.org/2000/svg" class="diagram" width="480" height="222" viewBox="0 0 480 222"
             role="img" aria-labelledby="home-sync-title" aria-describedby="home-sync-desc"
             font-family="JetBrains Mono, ui-monospace, monospace" font-size="15" text-anchor="middle"
             fill="currentColor" stroke-width="1.2">
          <title id="home-sync-title">How a notebook reaches your devices</title>
          <desc id="home-sync-desc">Solid blue arrows show end-to-end encrypted sync between the browser and Paper Pro through the weft relay. If paired sync is enabled, the dashed line shows a separate copy that reMarkable Cloud can read.</desc>
          <defs>
            <path id="home-sync-ink" d="M0 22C8 20 20 -2 17 4S4 34 23 17S22 24 32 20Q41 10 40 19L53 16" fill="none" stroke="currentColor" stroke-width="1.65"/>
            <g id="home-sync-exchange" color="var(--blue, #275dcc)">
              <text x="20.5" y="-12" font-size="15" font-weight="600">E2EE</text>
              <path d="M0 0H41m-6 -5 6 5-6 5M41 18H0m6 -5-6 5 6 5" fill="none" stroke="currentColor" stroke-width="1.6"/>
            </g>
          </defs>
          <text x="64" y="22">Browser</text>
          <text x="240" y="22">weft relay</text>
          <text x="411" y="22">Paper Pro</text>
          <g stroke="currentColor" fill="none">
            <rect x="5" y="48" width="118" height="74"/>
            <path d="M5 63H123M14 56h4m4 0h4m4 0h4"/>
            <rect x="369" y="36" width="84" height="112"/>
            <path d="M377 36V148"/>
          </g>
          <use href="#home-sync-ink" x="37" y="79"/>
          <use href="#home-sync-ink" x="388" y="80"/>
          <use href="#home-sync-exchange" x="134" y="86"/>
          <use href="#home-sync-exchange" x="310" y="86"/>
          <g fill="var(--blue, #275dcc)" font-size="13">
            {#each ciphertext.match(/.{14}/g) ?? [] as line, i}
              <text x="241" y={51 + i * 16}>{line}</text>
            {/each}
          </g>

          <rect x="10" y="181" width="180" height="34" stroke="var(--gray-6, #657285)" fill="none"/>
          <text x="100" y="203">reMarkable Cloud</text>
          <g stroke="var(--gray-8, #526073)" fill="none">
            <path d="M198 198H411V156" stroke-dasharray="4 4"/>
            <path d="M204 193l-6 5 6 5M406 162l5-6 5 6"/>
          </g>
          <text x="300" y="184" font-size="14" fill="var(--gray-8, #526073)">Paired sync (if enabled)</text>
        </svg>
    </div>
    <div class="copy">
        <h2 id="sync-heading">End-to-end encrypted sync</h2>
        <p>
            Your browser and reMarkable encrypt your edits before sending
            them to weft. The server can sync your notebooks without
            reading your notes or seeing your file names.
        </p>
        <p>
            On Paper Pro, experimental paired sync lets you keep using
            reMarkable’s apps. The tablet transfers edits both ways through
            a separate copy. reMarkable Cloud can read that copy.
        </p>
        <a class="wf-link" href="/docs/paired-sync">How paired sync works &rarr;</a>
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
        align-items: center;
        aspect-ratio: 1.6;
        background: linear-gradient(to left, #b5c5d9, #dbe5f1 49%, #f4f8fc 84%, var(--gray-0));
    }
    h2 {
        color: var(--gray-f);
        font-size: clamp(1.25rem, 2vw, 1.625rem);
        line-height: 1.25;
        margin-bottom: 0.5rem;
    }
    p { margin-bottom: 1rem; }
    @media (min-width: 800px) {
        section { grid-template-columns: 39% 61%; gap: 0; }
        .copy { order: -1; padding-left: 5%; }
    }
    @media (max-width: 597px), (min-width: 800px) and (max-width: 958px) {
        /* Match the neighbouring MCP illustration on narrow screens. */
        .stage { aspect-ratio: auto; }
        .diagram { min-height: calc(55cqw + 44px + clamp(26px, 8cqw, 34px)); }
    }
    .diagram {
        display: block;
        width: 93%;
        height: auto;
        margin-left: 5%;
        color: var(--gray-e);
    }
    @container (max-width: 440px) {
        .diagram { width: 100%; margin-left: 0; font-size: 17px; }
    }
</style>
