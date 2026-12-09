<script module lang="ts">
    export type SetupScreen = 'general' | 'storage' | 'software' | 'help' | 'general-help' | 'general-software' | 'wifi' | 'menu-button' | 'settings-entry' | 'software-version' | 'ssh-credentials'
</script>

<script lang="ts">

    import type { Snippet } from 'svelte'

    let { screen, caption, controls }: { screen: SetupScreen; caption: string; controls?: Snippet } = $props()

    const captures = {
        general: { x: 60.6, y: 38.85, width: 57.5, height: 4.7, alt: 'Paper Pro General settings, with the Storage row marked. Account detail is hidden.' },
        'general-help': { x: 8.6, y: 39.1, width: 15, height: 4.5, alt: 'Paper Pro settings with Help marked in the sidebar.' },
        'general-software': { x: 60.6, y: 19.8, width: 57.5, height: 4.4, alt: 'Paper Pro General settings with the Software row marked.' },
        wifi: { x: 60, y: 19.3, width: 59.5, height: 4.3, alt: 'Paper Pro Wi-Fi settings with the connected network row marked. Network names are hidden.' },
        'menu-button': { x: 3.5, y: 2.8, width: 5, height: 3.4, alt: 'Paper Pro home screen with the menu button marked. Notebook area hidden.' },
        'settings-entry': { x: 9.8, y: 97.6, width: 17.7, height: 4, alt: 'Paper Pro menu with Settings marked. Notebook area hidden.' },
        'software-version': { x: 33, y: 12.2, width: 30, height: 5.8, alt: 'Paper Pro Software settings with the current version marked.' },
        storage: { x: 46.5, y: 28.1, width: 59.5, height: 6.5, alt: 'Paper Pro Storage, with the USB web interface row marked. No cable is connected in this capture.' },
        help: { x: 60.6, y: 20.5, width: 57.5, height: 4.5, alt: 'Paper Pro Help settings, with the Copyrights and licenses row marked.' },
        software: { x: 48.9, y: 29.85, width: 66, height: 5.6, alt: 'Paper Pro Software settings, with the Advanced toggle marked.' },
    }
    const current = $derived(screen === 'ssh-credentials' ? null : captures[screen])
    const file = $derived(screen === 'general-help' || screen === 'general-software' ? 'general' : screen === 'software-version' ? 'software' : screen)
</script>

<figure class="paper-pro-setup">
    <div class="stage" class:with-controls={controls} class:credentials={screen === 'ssh-credentials'} class:short={screen === 'storage' || screen === 'help' || screen === 'wifi'} class:bottom={screen === 'settings-entry'}>
        <div class="device-crop">
            <div class="device">
                <div class="display" class:menu={screen === 'menu-button' || screen === 'settings-entry'}>
                    {#if current}
                        <img src="/setup/paper-pro-{file}.webp" alt={current.alt} width="830" height="1095" loading="lazy" />
                        <span
                            class="tap"
                            aria-hidden="true"
                            style:left={`${current.x}%`}
                            style:top={`${current.y}%`}
                            style:width={`${current.width}%`}
                            style:height={`${current.height}%`}
                        ></span>
                    {:else}
                        <div class="credential-screen">
                            <p>Copyrights and licenses</p>
                            <h4>Find GPLv3 Compliance</h4>
                            <dl>
                                <div><dt>Username</dt><dd>Shown on your tablet</dd></div>
                                <div><dt>Password</dt><dd aria-label="Hidden">••••••••</dd></div>
                            </dl>
                        </div>
                    {/if}
                </div>
                <img class="case" src="/setup/paper-pro-home-frame.webp" alt="" width="940" height="1254" loading="lazy" />
            </div>
        </div>
        {#if controls}
            <div class="figure-controls">{@render controls()}</div>
        {/if}
    </div>
    <figcaption class:bottom-caption={screen === 'settings-entry'}>{caption}</figcaption>
</figure>

<style>
    .paper-pro-setup {
        margin: 0.8rem 0 1.35rem;
    }

    .stage {
        position: relative;
        isolation: isolate;
        overflow: hidden;
        aspect-ratio: 2.15;
        border-radius: var(--radius);
        /* Keep the homepage's blue-gray palette, but retain color on the
           pale side so the exhibit doesn't blend into the white page. */
        --home-light: linear-gradient(60deg in srgb, #e4ecf5, #dbe6f2 40%, #ccdbea 64%, #b5c5d9);
        background: var(--home-light);
    }

    .stage.short { aspect-ratio: 2.65; }
    .stage.credentials { aspect-ratio: 2.4; }
    .stage.with-controls .device { top: clamp(2.6rem, 5vw, 3rem); }
    .stage.with-controls.bottom .device { top: auto; }
    .figure-controls {
        position: absolute;
        top: 0;
        right: 0.25rem;
        z-index: 1;
    }
    .stage.bottom {
        aspect-ratio: 3.5;
        background: linear-gradient(to top, rgb(185 204 229 / 0.24), transparent 50%), var(--home-light);
    }

    .device-crop {
        position: absolute;
        inset: 0;
        /* Soften only the edge that cuts through the tablet, not its intact rim. */
        mask-image: linear-gradient(to bottom, #000 calc(100% - 22px), rgb(0 0 0 / 0.42) calc(100% - 8px), transparent);
    }

    .bottom .device-crop {
        mask-image: linear-gradient(to top, #000 calc(100% - 22px), rgb(0 0 0 / 0.42) calc(100% - 8px), transparent);
    }

    .device {
        position: absolute;
        top: clamp(0.95rem, 3.6vw, 2.1rem);
        left: 50%;
        width: min(80%, 32rem);
        transform: translateX(-50%);
        filter: drop-shadow(0 4px 9px rgb(27 35 48 / 0.1));
    }

    .bottom .device {
        top: auto;
        bottom: clamp(0.55rem, 2.1vw, 1.25rem);
    }

    .case {
        position: relative;
        display: block;
        width: 100%;
        height: auto;
        filter: grayscale(1);
    }

    /* Let the casing's original transparent glass opening define the edge.
       The screen sits under the lip with a small bleed, at its native ratio. */
    .display {
        position: absolute;
        /* Underlap the frame evenly at the top and sides. The frame itself
           defines the visible opening, including its curved corners. */
        top: 4.45%;
        left: 5.64%;
        width: 88.30%;
        aspect-ratio: 830 / 1095;
        overflow: hidden;
        background: #ddd;
    }

    .display img {
        display: block;
        width: 100%;
        height: 100%;
        /* Match the homepage tablet's #ddd paper white without grading the case or tap marker. */
        filter: brightness(87%);
    }

    /* The menu captures already use a dimmer paper white (232 vs 255).
       Normalize that background to the same #ddd as the other screens. */
    .display.menu img { filter: brightness(95.3%); }

    .credential-screen {
        padding: 4% 8%;
        font: clamp(0.64rem, 1.45vw, 0.95rem)/1.4 system-ui, sans-serif;
        color: #1d2329;
    }
    .credential-screen p { color: #49525d; }
    .credential-screen h4 { margin: 0.25em 0 0.6em; font-size: 1.25em; font-weight: 600; }
    .credential-screen dl { border-block: 1px solid #92979d; }
    .credential-screen dl div { display: flex; justify-content: space-between; gap: 0.75em; padding: 0.35em 0; }
    .credential-screen dl div + div { border-top: 1px solid #a9adb2; }
    .credential-screen dd { margin: 0; color: #49525d; }


    .tap {
        --tap-ink: #707781;
        position: absolute;
        transform: translate(-50%, -50%);
        pointer-events: none;
        background:
            linear-gradient(var(--tap-ink), var(--tap-ink)) left top / 8px 1.5px,
            linear-gradient(var(--tap-ink), var(--tap-ink)) left top / 1.5px 7px,
            linear-gradient(var(--tap-ink), var(--tap-ink)) right top / 8px 1.5px,
            linear-gradient(var(--tap-ink), var(--tap-ink)) right top / 1.5px 7px,
            linear-gradient(var(--tap-ink), var(--tap-ink)) left bottom / 8px 1.5px,
            linear-gradient(var(--tap-ink), var(--tap-ink)) left bottom / 1.5px 7px,
            linear-gradient(var(--tap-ink), var(--tap-ink)) right bottom / 8px 1.5px,
            linear-gradient(var(--tap-ink), var(--tap-ink)) right bottom / 1.5px 7px;
        background-repeat: no-repeat;
    }

    figcaption {
        margin-top: 0.55rem;
        color: var(--gray-7);
        text-align: left;
        font-size: 0.78rem;
    }
    .bottom-caption { margin-top: 0.4rem; }

    @media (max-width: 720px) {
        .stage { aspect-ratio: 1.9; }
        .stage.short { aspect-ratio: 2.34; }
        .stage.credentials { aspect-ratio: 1.7; }
    }

    @media (max-width: 540px) {
        .stage { aspect-ratio: 1.56; }
        .stage.short { aspect-ratio: 1.82; }
        .stage.credentials { aspect-ratio: 1.38; }
        .stage.bottom { aspect-ratio: 2.25; }
        .device { width: 87%; }
    }
</style>
