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

<section class="wf-feature" id="mac" aria-labelledby="mac-heading">
    <div class="stage">
        <img class="library" src={library} width="1728" height="1590" loading="lazy"
            alt="Notebooks and PDFs from the reMarkable desktop app open in Weft in Safari." />
        <svg class="arrows" viewBox="0 0 760 475" aria-hidden="true" fill="none"
            stroke="currentColor" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round">
            <path d="M555 278L497 270m9-5-9 5 7 7"/>
            <path d="M549 316H513m8-5-8 5 8 5"/>
            <path d="M548 354L487 361m7-7-7 7 9 4"/>
            <path d="M553 377L513 406m4-9-4 9 10-1"/>
            <path d="M568 388L513 451m2-10-2 10 10-3"/>
        </svg>
        <div class="source">
            <img src={desktop} width="1024" height="1024" loading="lazy" alt="" />
        </div>
    </div>
    <div class="copy">
        <h2 id="mac-heading">Try Weft without Developer Mode</h2>
        <p>
            Weft opens the same notebooks and PDFs that the official reMarkable
            desktop app downloads to your Mac. You don’t need a Weft account
            or any new software on your tablet.
        </p>
        <p>
            Draw in your browser. Weft saves a draft on your Mac.
            <strong>Send page</strong> writes your edits back to the same file.
            Run <strong>Check sync</strong> in the reMarkable app to update
            that page on your tablet.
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
    .stage { overflow: hidden; }
    img { position: absolute; height: auto; }
    .library {
        width: 86.95%;
        left: 3.4%;
        top: 11%;
        border-radius: 1.2% 1.2% 0 0;
        box-shadow: 0 0 0 1px #18233222, 0 10px 26px -6px #20314930;
    }
    .arrows {
        position: absolute;
        inset: 0;
        width: 100%;
        color: #252525;
        pointer-events: none;
    }
    .source {
        position: absolute;
        width: 18.6%;
        aspect-ratio: 1;
        right: 8%;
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
    h2 { text-wrap: balance; }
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
</style>
