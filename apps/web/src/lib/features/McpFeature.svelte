<script lang="ts">
    import { onMount } from 'svelte'
    import { ArrowUp, Pause, Play } from '@lucide/svelte'
    import tablet from './tablet-cutout.webp'
    import drawing from './ginkgo-loop.mp4'
    import hdDrawing from './ginkgo-hd-loop.mp4'
    import smallDrawing from './ginkgo-small-loop.mp4'
    import poster from './ginkgo.webp'

    let video: HTMLVideoElement
    let paused = $state(true)
    let enabled = $state(false)
    let visible = $state(false)

    function replay() {
        video.currentTime = 0
        enabled = true
    }

    $effect(() => {
        if (visible && enabled) void video.play().catch((error) => {
            // A browser can block autoplay. Leave the play button available.
            if (error.name !== 'AbortError') enabled = false
        })
        else video.pause()
    })

    onMount(() => {
        const motion = matchMedia('(prefers-reduced-motion: reduce)')
        function preferenceChanged() {
            enabled = !motion.matches
        }

        const observer = new IntersectionObserver(([entry]) => {
            visible = entry.isIntersecting
        })
        preferenceChanged()
        observer.observe(video)
        motion.addEventListener('change', preferenceChanged)
        return () => {
            observer.disconnect()
            motion.removeEventListener('change', preferenceChanged)
        }
    })
</script>

<section id="mcp" aria-labelledby="mcp-heading">
    <div class="stage">
        <div class="device">
            <img src={tablet} width="2233" height="2304" loading="lazy" alt="" />
            <video
                bind:this={video}
                onplay={() => (paused = false)}
                onpause={() => (paused = true)}
                {poster}
                width="1008"
                height="756"
                preload="none"
                muted disablepictureinpicture disableremoteplayback
                loop
                playsinline
                aria-label="An agent draws and signs a ginkgo leaf on a reMarkable Paper Pro."
            >
                <source src={smallDrawing} media="(max-width: 1040px) and (max-resolution: 1.5dppx), (max-width: 440px) and (max-resolution: 2dppx)" type="video/mp4" />
                <source src={hdDrawing} media="(min-resolution: 1.75dppx) and (min-width: 800px), (min-resolution: 2.5dppx)" type="video/mp4" />
                <source src={drawing} type="video/mp4" />
            </video>
        </div>
        <button class="prompt" type="button" onclick={replay}>
            <span class="sr-only">Replay the drawing. </span>
            Draw a ginkgo leaf. Sign “by astra 6.3”
            <span class="send"><ArrowUp size={18} strokeWidth={2.3} /></span>
        </button>
        <button class="playback"
            type="button"
            aria-label={paused ? 'Play drawing' : 'Pause drawing'}
            onclick={() => (enabled = paused)}
        >
            {#if paused}<Play size={16} />{:else}<Pause size={16} />{/if}
        </button>
    </div>
    <div class="copy">
        <h2 id="mcp-heading">MCP and CLI support</h2>
        <p>
            Weft’s optional MCP server lets an AI assistant read text and handwriting,
            preview drawings and look through page history in your reMarkable notebooks.
            With your permission, it can edit pages and organise your library. You can
            do the same from the command line with <code>weft tool</code>.
        </p>
        <p>
            Developers can install <code>weft-tablet</code> separately to give an agent
            control of a reMarkable. It can see the screen, tap, zoom and draw with the pen.
        </p>
        <a class="wf-link" href="/docs/mcp">Set up MCP or the CLI &rarr;</a>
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
        position: relative;
        isolation: isolate;
        overflow: hidden;
        aspect-ratio: 1.6;
        /* Reverse the home banner's light so it meets the page behind the copy. */
        background: linear-gradient(to right, #b5c5d9, #dbe5f1 49%, #f4f8fc 84%, var(--gray-0));
    }
    .device {
        position: absolute;
        width: 102%;
        left: -4.5%;
        top: -5%;
        filter: drop-shadow(2px 5px 10px rgb(31 41 55 / 14%));
    }
    img, video {
        display: block;
        width: 100%;
        height: auto;
    }
    /* Leave the original Paper Pro toolbar clear to the left of the ink. */
    video {
        position: absolute;
        left: 17%;
        top: 11.6%;
        width: 70%;
        mix-blend-mode: multiply;
    }
    .prompt {
        position: absolute;
        bottom: 18.5%;
        right: 2%;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 2cqw;
        width: max-content;
        white-space: nowrap;
        border-radius: 2rem;
        background: white;
        box-shadow: 0 2px 5px #1b24301a, 0 6px 20px #1b24301a, 0 0 0 1px #141d2c0c;
        color: #202020;
        font: 450 clamp(11px, 1.95cqw, 15px)/1.25 system-ui, sans-serif;
        padding: 1.1cqw 1.15cqw 1.1cqw 3cqw;
        cursor: pointer;
    }
    .send {
        display: grid;
        place-items: center;
        width: clamp(22px, 5.3cqw, 36px);
        aspect-ratio: 1;
        background: #171717;
        color: white;
        border-radius: 50%;
    }
    .prompt:hover .send { background: #353535; }
    .playback {
        position: absolute;
        bottom: 0.35rem;
        right: 2%;
        width: 2rem;
        height: 2rem;
        display: grid;
        place-items: center;
        color: var(--gray-b);
        cursor: pointer;
    }
    .playback:hover, .playback:focus-visible { color: var(--gray-f); }
    @media (hover: hover) {
        .stage:not(:hover, :focus-within) .playback { opacity: 0; }
    }
    @container (max-width: 565px) {
        .device { top: -3.5cqw; }
        .prompt {
            position: relative;
            inset: auto;
            margin: calc(55cqw + 12px) 2% 20px auto;
            padding: 6px 6px 6px 4cqw;
            gap: 3cqw;
            font-size: clamp(10px, 3.5cqw, 15px);
        }
        .send { width: clamp(26px, 8cqw, 34px); }
        .playback { right: 15%; bottom: calc(36px + clamp(26px, 8cqw, 34px)); }
    }
    h2 {
        color: var(--gray-f);
        font-size: clamp(1.25rem, 2vw, 1.625rem);
        line-height: 1.25;
        margin-bottom: 0.5rem;
    }
    p { margin-bottom: 1rem; }
    @media (max-width: 597px), (min-width: 800px) and (max-width: 958px) {
        .stage { aspect-ratio: auto; }
    }
    @media (min-width: 800px) {
        section {
            grid-template-columns: 61% 39%;
            gap: 0;
        }
        .prompt {
            gap: 3cqw;
        }
        .copy { padding-right: 5%; }
    }
</style>
