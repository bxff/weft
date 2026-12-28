<script lang="ts">
    import { onDestroy } from 'svelte'
    import { macInstall } from '$lib/mac-install'
    import { Check, Copy } from '@lucide/svelte'
    import library from './mac-library.webp'
    import desktop from './remarkable-desktop.png'

    const { origin, base } = macInstall(import.meta.env.PUBLIC_WEFT_MAC_RELEASE)
    const command = `curl -fsSL ${origin}/mac.sh | sh`
    let line: HTMLElement
    let status = $state('')
    let timer: ReturnType<typeof setTimeout>
    onDestroy(() => clearTimeout(timer))

    async function copy() {
        try {
            await navigator.clipboard.writeText(command)
            status = 'Copied'
        } catch {
            window.getSelection()?.selectAllChildren(line)
            status = 'Press ⌘C to copy'
        }
        clearTimeout(timer)
        timer = setTimeout(() => status = '', 3000)
    }
</script>

<section id="mac" aria-labelledby="mac-heading">
    <div class="stage">
        <img class="library" src={library} width="1728" height="1590" loading="lazy"
            alt="Notebooks and PDFs from the reMarkable desktop app open in Weft in Safari." />
        <div class="source">
            <img src={desktop} width="1024" height="1024" loading="lazy" alt="" />
        </div>
    </div>
    <div class="copy">
        <h2 id="mac-heading">Try Weft without Developer Mode</h2>
        <p>
            Open notebooks and PDFs from the reMarkable desktop app in your
            browser. Weft runs locally on your Mac. You don’t need to sign in
            to Weft or install anything on your tablet.
        </p>
        <p>
            Weft saves drafts on your Mac. To sync a page manually, quit
            reMarkable, click <strong>Send page</strong> in Weft, then reopen
            reMarkable and choose <strong>Check sync</strong>.
        </p>
        {#if !base}
            <p class="requirements">
                The first install needs the <a class="wf-link" href="/docs/tools#build-try-weft">Xcode Command Line Tools</a> with Swift 6, Bun, Rust with rustup and Node.js 22.12 or later.
            </p>
        {/if}
        <p class="instruction" role="status">{status || 'Run in Terminal on your Mac'}</p>
        <div class="command">
            <code bind:this={line}>{command}</code>
            <button type="button" aria-label="Copy Mac install command" title="Copy command" onclick={copy}>
                {#if status === 'Copied'}<Check size={16} />{:else}<Copy size={16} />{/if}
            </button>
        </div>
        <a class="wf-link" href="/docs/mac">How to sync a page &rarr;</a>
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
        container-type: inline-size;
        overflow: hidden;
        aspect-ratio: 1.6;
        background: linear-gradient(to right, #b5c5d9, #dbe5f1 49%, #f4f8fc 84%, var(--gray-0));
    }
    img { position: absolute; height: auto; }
    .library {
        width: 86%;
        left: 7%;
        top: 11%;
        border-radius: 1.2% 1.2% 0 0;
        box-shadow: 0 0 0 1px #18233222, 0 10px 26px -6px #20314930;
    }
    .source {
        position: absolute;
        width: 18.6%;
        aspect-ratio: 1;
        right: 4.8%;
        top: 51%;
        transform: rotate(9deg);
        overflow: hidden;
        border-radius: 23%;
        background: white;
        box-shadow: 0 0 0 0.5px #20314926, 0 0.6cqw 1.2cqw #20314929;
    }
    .source img {
        /* The Mac icon includes a transparent margin on each side. */
        width: 125%;
        max-width: none;
        inset: -12.5%;
    }
    h2 {
        color: var(--gray-f);
        font-size: clamp(1.25rem, 2vw, 1.625rem);
        line-height: 1.25;
        margin-bottom: 0.5rem;
        text-wrap: balance;
    }
    p { margin-bottom: 1rem; }
    strong { font-weight: 500; color: var(--gray-f); white-space: nowrap; }
    .instruction { margin-bottom: 0.4rem; font-size: 0.9rem; }
    .requirements { font-size: 0.85rem; margin-bottom: 0.6rem; }
    .command {
        position: relative;
        display: flex;
        align-items: center;
        gap: 0.4rem;
        border: 1px solid var(--gray-4);
        color: var(--gray-f);
        padding-left: 0.75rem;
        margin-bottom: 0.8rem;
    }
    code {
        flex: 1;
        font: inherit;
        font-size: clamp(0.8rem, 1.1vw, 0.92rem);
        text-wrap: balance;
        min-width: 0;
        line-height: 1.6;
        -webkit-user-select: all;
        user-select: all;
        overflow-wrap: anywhere;
        padding-block: 0.5rem;
    }
    button {
        display: grid;
        place-items: center;
        width: 2.5rem;
        height: 2.5rem;
        color: var(--gray-b);
        cursor: pointer;
    }
    button:hover, button:focus-visible { color: var(--gray-f); }
    @media (min-width: 800px) {
        section { grid-template-columns: 61% 39%; gap: 0; }
        .copy { padding-right: 5%; }
    }
</style>
