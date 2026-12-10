<script module lang="ts">
    export type SetupScreen = 'general' | 'storage' | 'software' | 'help' | 'general-help' | 'general-software' | 'wifi' | 'menu-button' | 'settings-entry' | 'software-version' | 'ssh-compliance' | 'software-advanced'
</script>

<script lang="ts">

    import type { Snippet } from 'svelte'

    let { screen, caption, controls, showLowerScreen = false }: { screen: SetupScreen; caption: string; controls?: Snippet; showLowerScreen?: boolean } = $props()

    const captures: Record<SetupScreen, { alt: string; point?: [number, number] }> = {
        general: { point: [86.6, 39.0], alt: 'Paper Pro General settings, with the Storage row visible. Account detail is hidden.' },
        'general-help': { point: [12.5, 39.8], alt: 'Paper Pro settings with Help visible in the sidebar.' },
        'general-software': { point: [86.6, 20.7], alt: 'Paper Pro General settings with the Software row visible.' },
        wifi: { alt: 'Paper Pro Wi-Fi settings showing a connected network. Network names are hidden.' },
        'menu-button': { point: [5, 3.3], alt: 'Paper Pro My files screen with the menu button visible and demo notebooks below.' },
        'settings-entry': { point: [10.9, 97.65], alt: 'Paper Pro menu with Settings and demo notebooks visible.' },
        'software-version': { point: [44, 13], alt: 'Paper Pro Software settings with the current version visible.' },
        storage: { point: [78.7, 27.3], alt: 'Paper Pro Storage, with the USB web interface row visible and the switch on.' },
        'ssh-compliance': { point: [49, 41.3], alt: 'Paper Pro General Information screen showing GPLv3 Compliance. The password is redacted.' },
        help: { point: [86.5, 20.6], alt: 'Paper Pro Help settings, with the Copyrights and licenses row visible.' },
        'software-advanced': { point: [77.3, 43.4], alt: 'Paper Pro Software settings with Advanced open and the Developer mode row showing Enabled.' },
        software: { point: [77.6, 29.7], alt: 'Paper Pro Software settings, with the Advanced toggle visible.' },
    }
    const current = $derived(captures[screen])
    const file = $derived(screen === 'general-help' || screen === 'general-software' ? 'general' : screen === 'software-version' ? 'software' : screen)
</script>

<figure class="paper-pro-setup">
    <div class="stage" class:with-controls={controls} class:show-lower-screen={showLowerScreen} class:ssh-detail={screen === 'ssh-compliance'} class:advanced-detail={screen === 'software-advanced'} class:short={screen === 'storage' || screen === 'help' || screen === 'wifi'} class:bottom={screen === 'settings-entry'}>
        <div class="device-crop">
            <div class="device">
                <div class="display">
                    <img src="/setup/paper-pro-{file}.webp" alt={current.alt} width="1632" height="2154" loading="lazy" />
                    {#if current.point}
                        <img class="tap-pointer" alt=""
                            style:left={`${current.point[0]}%`} style:top={`${current.point[1]}%`}
                            src="/setup/macos-arrow.png" width="17" height="23" />
                    {/if}
                </div>
                <img class="case" src="/setup/paper-pro-home-frame.webp" alt="" width="1880" height="2508" loading="lazy" />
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
        container-type: inline-size;
        --tablet-width: min(80cqw, 32rem);
        --bottom-inset: clamp(0.55rem, 2.1vw, 1.25rem);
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
    .stage.stage.with-controls { aspect-ratio: 2.15; background: var(--home-light); }
    /* Keep the same tablet scale across slides. The SSH tour needs a taller
       stage to fit the credential heading and the bottom bezel together. */
    .stage.show-lower-screen {
        inline-size: 100%;
        min-block-size: calc(var(--tablet-width) * 0.84 + var(--bottom-inset) + 3px);
    }
    .stage.with-controls .device { top: clamp(2.6rem, 5vw, 3rem); }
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
    }

    .device {
        position: absolute;
        top: clamp(0.95rem, 3.6vw, 2.1rem);
        inset-inline: 0;
        width: var(--tablet-width);
        margin-inline: auto;
        filter: drop-shadow(0 4px 9px rgb(27 35 48 / 0.1));
    }

    .stage.ssh-detail .device,
    .stage.bottom .device {
        top: auto;
        bottom: var(--bottom-inset);
    }

    .case {
        position: relative;
        display: block;
        width: 100%;
        height: auto;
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
        aspect-ratio: 1632 / 2154;
        background: #ddd;
        /* Fill the sub-pixel gap under the case without stretching the screenshot. */
        box-shadow: 0 0 0 3px #ddd;
    }

    .display > img:not(.tap-pointer) {
        display: block;
        width: 100%;
        height: 100%;
        /* Match the homepage tablet's #ddd paper white without grading the case or tap marker. */
        filter: brightness(86.6667%);
    }

    .tap-pointer {
        position: absolute;
        width: 17px;
        height: 23px;
        z-index: 1;
        transform: translate(-4px, -4px);
        transform-origin: 4px 4px;
        pointer-events: none;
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
        .stage.stage.with-controls { aspect-ratio: 1.9; }
    }

    @media (max-width: 540px) {
        .stage { aspect-ratio: 1.56; }
        .stage.short { aspect-ratio: 1.82; }
        .stage.bottom { aspect-ratio: 2.25; }
        .stage.stage.with-controls { aspect-ratio: 1.56; }
        .paper-pro-setup { --tablet-width: 87cqw; }
        .stage.show-lower-screen {
            min-block-size: calc(var(--tablet-width) * 0.84 + var(--bottom-inset) + 47px);
        }
        .stage.ssh-detail .device-crop { top: 44px; overflow: hidden; }
        .stage.advanced-detail .device { transform: translateY(-5%); }
    }
</style>
