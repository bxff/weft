<script module lang="ts">
    export type SetupScreen = 'general' | 'storage' | 'software' | 'help' | 'general-help' | 'general-software' | 'menu-button' | 'settings-entry' | 'software-version' | 'ssh-compliance' | 'software-advanced'
</script>

<script lang="ts">

    import type { Snippet } from 'svelte'

    let { screen, caption, controls, showLowerScreen = false }: { screen: SetupScreen; caption: string; controls?: Snippet; showLowerScreen?: boolean } = $props()

    const captures: Record<SetupScreen, string> = {
        general: 'Paper Pro General settings, with the Storage row visible. Account detail is hidden.',
        'general-help': 'Paper Pro settings with Help visible in the sidebar.',
        'general-software': 'Paper Pro General settings with the Software row visible.',
        'menu-button': 'Paper Pro My files screen with the menu button visible and demo notebooks below.',
        'settings-entry': 'Paper Pro menu with Settings and demo notebooks visible.',
        'software-version': 'Paper Pro Software settings with the current version visible.',
        storage: 'Paper Pro Storage, with the USB web interface row visible and the switch on.',
        'ssh-compliance': 'Paper Pro General Information screen showing GPLv3 Compliance. The password is redacted.',
        help: 'Paper Pro Help settings, with the Copyrights and licenses row visible.',
        'software-advanced': 'Paper Pro Software settings with Advanced open and the Developer mode row showing Enabled.',
        software: 'Paper Pro Software settings, with the Advanced toggle visible.',
    }
    const current = $derived(captures[screen])
</script>

<figure class="paper-pro-setup">
    <div class="stage" class:with-controls={controls} class:show-lower-screen={showLowerScreen} class:ssh-detail={screen === 'ssh-compliance'} class:advanced-detail={screen === 'software-advanced'} class:short={screen === 'storage' || screen === 'help'} class:bottom={screen === 'settings-entry'}>
        <div class="device-crop">
            <picture class="device">
                <source media="(max-width: 540px)" srcset="/setup/paper-pro-{screen}-tablet-mobile.webp" />
                <img src="/setup/paper-pro-{screen}-tablet.webp" alt={current} width="1880" height="2508" loading="lazy" />
            </picture>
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

    .device img {
        display: block;
        width: 100%;
        height: auto;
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
