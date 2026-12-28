<script lang="ts">
    import { onMount } from 'svelte'
    import { Pause, Play } from '@lucide/svelte'
    import syncDiagram from '$lib/docs/content/figures/start.svg?raw'

    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    let stage: HTMLDivElement
    let enabled = $state(false)
    let visible = $state(false)

    onMount(() => {
        const motion = matchMedia('(prefers-reduced-motion: reduce)')
        const preferenceChanged = () => { enabled = !motion.matches }
        const observer = new IntersectionObserver(([entry]) => {
            visible = entry.intersectionRatio >= 0.25
        }, { threshold: 0.25 })
        observer.observe(stage)
        preferenceChanged()
        motion.addEventListener('change', preferenceChanged)
        return () => {
            observer.disconnect()
            motion.removeEventListener('change', preferenceChanged)
        }
    })

    $effect(() => {
        if (!enabled || !visible) return
        const rows = stage.querySelectorAll('#start-ciphertext text')
        // Refresh scattered characters so the block never flashes all at once.
        const timer = window.setInterval(() => {
            for (const row of rows) {
                row.textContent = row.textContent!.replace(/./g, char =>
                    Math.random() < 0.3 ? alphabet[Math.floor(Math.random() * alphabet.length)] : char)
            }
        }, 75)
        return () => window.clearInterval(timer)
    })
</script>

<section class="wf-feature reverse" id="sync" aria-labelledby="sync-heading">
    <div class="stage" bind:this={stage}>
        <div class="diagram">{@html syncDiagram}</div>
        <button class="playback" type="button"
            aria-label={enabled ? 'Pause encrypted text animation' : 'Play encrypted text animation'}
            onclick={() => (enabled = !enabled)}
        >
            {#if enabled}<Pause size={16} />{:else}<Play size={16} />{/if}
        </button>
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
    .stage { display: grid; align-items: center; }
    @media (max-width: 799px) {
        .stage { --figure-ratio: 1.85; }
    }
    .playback {
        position: absolute;
        right: 2%;
        bottom: 0.35rem;
        display: grid;
        place-items: center;
        width: 2rem;
        height: 2rem;
        color: var(--gray-b);
        cursor: pointer;
    }
    .playback:hover, .playback:focus-visible { color: var(--gray-f); }
    @media (hover: hover) {
        .stage:not(:hover, :focus-within) .playback { opacity: 0; }
    }
    .diagram :global(svg) {
        display: block;
        width: 93%;
        height: auto;
        margin-left: 5%;
        color: var(--gray-e);
    }
    @container (max-width: 440px) {
        .diagram :global(svg) { width: 96%; margin-left: 2%; font-size: 17px; }
    }
</style>
