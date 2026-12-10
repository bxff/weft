<script module lang="ts">
    export type SetupScreen = 'general' | 'storage' | 'software' | 'help' | 'general-help' | 'general-software' | 'menu-button' | 'settings-entry' | 'software-version' | 'ssh-compliance' | 'software-advanced'
</script>

<script lang="ts">

    import type { Snippet } from 'svelte'
    import dimensions from './paper-pro-setup-scenes.json'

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
    const scene = $derived(showLowerScreen && (screen === 'menu-button' || screen === 'settings-entry') ? `${screen}-ssh` as const : screen)
    const size = $derived(dimensions[scene])
</script>

<figure class="paper-pro-setup">
    <div class="stage">
        <picture>
            <source media="(max-width: 540px)" srcset="/setup/paper-pro-{scene}-scene-mobile.webp" width={size.mobile[0]} height={size.mobile[1]} />
            <source media="(max-width: 720px)" srcset="/setup/paper-pro-{scene}-scene-medium.webp" width={size.medium[0]} height={size.medium[1]} />
            <img src="/setup/paper-pro-{scene}-scene-desktop.webp" alt={current} width={size.desktop[0]} height={size.desktop[1]} loading="lazy" />
        </picture>
        {#if controls}
            <div class="figure-controls">{@render controls()}</div>
        {/if}
    </div>
    <figcaption class:bottom-caption={screen === 'settings-entry'}>{caption}</figcaption>
</figure>

<style>
    .paper-pro-setup { margin: 0.8rem 0 1.35rem; }

    .stage {
        position: relative;
        overflow: hidden;
        border-radius: var(--radius);
    }

    picture, picture img {
        display: block;
        width: 100%;
        height: auto;
    }

    .figure-controls {
        position: absolute;
        top: 0;
        right: 0.25rem;
    }

    figcaption {
        margin-top: 0.55rem;
        color: var(--gray-7);
        text-align: left;
        font-size: 0.78rem;
    }

    .bottom-caption { margin-top: 0.4rem; }
</style>
